import { listPythonComponents } from '../../functions-api/revisions/component-list.mjs';
import { fetchPythonComponent } from '../../functions-api/revisions/python-component.mjs';
import { javascriptFixture } from '../../../../tests/support/javascript-component.mjs';
import { managedFixture } from '../../../../tests/support/managed-component.mjs';
import { goFixture } from '../../../../tests/support/go-component.mjs';
import { fnFlowInvoke } from '../../flow-function-invoke.mjs';
import { workerEngineRefusal, workerResult, tokenResponse, identity as dispatcher } from '../../../../tests/support/native-dispatch-fixture.mjs';
import { FUNCTION_LANGUAGES, languageForBuild } from '../../function-builds/languages.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { runInNewContext } from 'node:vm';
import { join } from 'node:path';
import { randomUUID, createHash, generateKeyPairSync, sign } from 'node:crypto';
import pg from 'pg';
import { FN_HANDLERS, runAuthorizedFunction } from '../../fn-handlers.mjs';
import { fnBuildUpload } from '../../function-builds/upload.mjs';
import { createBuildRunner } from '../../function-builds/runner.mjs';
import { buildJobSpec, buildJobConfig } from '../../function-builds/job.mjs';
import { nativeEligible } from '../../function-builds/mode.mjs';
import { forwardMigration } from '../../governance-schema.mjs';
import { createActiveRevisionBinding } from '../../functions-api/revisions/active-binding.mjs';
import { createRevisionRuntimeReader } from '../../revision-runtime-manifest.mjs';
import { usesSecretHelper } from '../../function-secret-refs.mjs';
import { scope as baseScope, source, clock, env as baseEnv, fixture, memoryObjects, readSigningKey } from '../../../../tests/support/python-component.mjs';

const TENANT = 't1';
const IMAGE = `registry.example/falcone/builder@sha256:${'a'.repeat(64)}`;
const env = { ...baseEnv, FUNCTIONS_NATIVE_ALPHA_ALLOWLIST: '', FUNCTIONS_SOURCE_BUILD: 'beta', FUNCTIONS_SOURCE_BUILD_TESTERS: 'tess, tom',
  FUNCTIONS_BUILD_NAMESPACE: 'fn-builds', FUNCTIONS_BUILDER_IMAGE: IMAGE, FUNCTIONS_BUILD_UPLOAD_URL_BASE: 'http://127.0.0.1:1' };
const identity = (overrides = {}) => ({ sub: 'u-tess', username: 'tess', tenantId: TENANT, workspaceId: 'w1', workspaceIds: ['w1'], roles: ['workspace_owner'], ...overrides });

// ---- a fake Kubernetes API: Jobs, ConfigMaps and Secrets, with owner-reference cascade ------------
function fakeKube() {
  const objects = new Map();
  const calls = [];
  const request = async (method, path, body) => {
    calls.push({ method, path });
    const match = /^\/(?:apis\/batch\/v1|api\/v1)\/namespaces\/([^/]+)\/(jobs|configmaps|secrets)(?:\/([^/]+))?$/.exec(path);
    assert.ok(match, `unexpected Kubernetes path ${path}`);
    const [, namespace, kind, name] = match;
    const key = `${kind}/${namespace}/${name ?? body?.metadata?.name}`;
    if (method === 'POST') {
      if (objects.has(key)) throw Object.assign(new Error('exists'), { code: 'KUBE_HTTP_409' });
      const stored = structuredClone(body);
      if (kind === 'jobs') stored.metadata.uid = randomUUID();
      objects.set(key, stored);
      return { status: 201, body: stored };
    }
    if (method === 'GET') return objects.has(key) ? { status: 200, body: structuredClone(objects.get(key)) } : { status: 404, body: null };
    if (method === 'DELETE') {
      const job = objects.get(key);
      objects.delete(key);
      if (kind === 'jobs' && job) for (const [k, o] of objects) if (o.metadata.ownerReferences?.some(ref => ref.uid === job.metadata.uid)) objects.delete(k);
      return { status: job ? 200 : 404, body: null };
    }
    throw new Error(`unexpected ${method}`);
  };
  const jobs = () => [...objects.entries()].filter(([k]) => k.startsWith('jobs/')).map(([, v]) => v);
  const end = (name, type) => { objects.get(`jobs/fn-builds/${name}`).status = { conditions: [{ type, status: 'True' }] }; };
  return { request, calls, objects, jobs, end, vanish: name => objects.delete(`jobs/fn-builds/${name}`) };
}

// ---- the upload endpoint, wrapped the way server.mjs wraps it -------------------------------------
async function uploadServer(pool, options = {}) {
  const objects = memoryObjects();
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const buildId = /\/function-builds\/([^/]+)\/result$/.exec(req.url)?.[1];
    await fnBuildUpload({ pool, env: options.env ?? env, clock: options.clock, req, rawBody: Buffer.concat(chunks), contentType: String(req.headers['content-type'] ?? ''),
      params: { buildId }, pythonAlphaClock: options.pythonAlphaClock ?? clock, pythonComponentObjects: objects, pythonSigningKeyReader: readSigningKey }, res);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, objects, close: () => new Promise(resolve => server.close(resolve)) };
}

// ---- the fake builder: does what the real one does with the Job's ConfigMap and Secret --------------
const componentFor = n => Buffer.from([0, 97, 115, 109, 13, 0, 1, 0, n]);
async function postResult(url, token, { result, component }) {
  const form = new FormData();
  form.append('result.json', new Blob([JSON.stringify(result)], { type: 'application/json' }), 'result.json');
  if (component) form.append('component.wasm', new Blob([component]), 'component.wasm');
  const response = await fetch(url, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: form, redirect: 'manual' });
  return { status: response.status, body: await response.json() };
}
// The source builder reports the current Python imports; the fixture's own are the prebuilt ones.
function pythonBuild(bytes) {
  const payload = fixture(bytes);
  payload.manifest.engineVersion = payload.build.wasmtimeVersion = languageForBuild('python').profile.wasmtimeVersion;
  payload.manifest.imports = [...languageForBuild('python').allowance.imports];
  return payload;
}
function builderOutput(kube, name, behaviour = 'ok', n = 1) {
  const map = kube.objects.get(`configmaps/fn-builds/${name}`);
  const request = JSON.parse(map.data['request.json']);
  assert.equal(request.version, 1);
  if (behaviour === 'syntax') return { result: { version: 1, status: 'failed', code: 'SYNTAX_ERROR', message: 'invalid syntax', line: 2 } };
  const input = request.language === 'python' ? pythonBuild(componentFor(n))
    : ['java', 'dotnet'].includes(request.language) ? managedFixture(request.language, componentFor(n))
    : request.language === 'go' ? goFixture(componentFor(n)) : javascriptFixture(request.language, componentFor(n), request.entrypoint);
  return { component: componentFor(n), result: { version: 1, status: 'succeeded', sourceDigest: request.sourceDigest, build: input.build,
    // the real builder leaves grants empty and the configuration empty on purpose
    manifest: { ...input.manifest, grants: [], effectiveConfiguration: {} } } };
}
async function runBuilder(kube, upload, name, behaviour = 'ok', n = 1) {
  const job = kube.objects.get(`jobs/fn-builds/${name}`);
  const token = kube.objects.get(`secrets/fn-builds/${name}`).stringData.token;
  const buildId = `bld_${name.replace('fnbuild-', '')}`;
  const answer = await postResult(`${upload.url}/v1/internal/function-builds/${buildId}/result`, token, builderOutput(kube, name, behaviour, n));
  kube.end(job.metadata.name, 'Complete');
  return answer;
}

// ---- database ---------------------------------------------------------------------------------------
async function database(run) {
  const admin = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await admin.connect();
  const schema = `source_builds_${randomUUID().replaceAll('-', '')}`;
  let pool;
  try {
    await admin.query(`CREATE SCHEMA ${schema}`);
    pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, options: `-c search_path=${schema},public` });
    for (const name of ['126-revision-route-storage', '127-revision-runtime-manifest']) {
      await pool.query(forwardMigration(readFileSync(`packages/provisioning-orchestrator/src/migrations/${name}.sql`, 'utf8')));
    }
    await pool.query(`CREATE TABLE fn_actions (resource_id text PRIMARY KEY, tenant_id text, workspace_id text, action_name text, source_code text,
      runtime text, entrypoint text, lifecycle_status text DEFAULT 'active', ksvc_name text, version int DEFAULT 1)`);
    for (const name of ['003-function-backend-selection', '004-function-builds', '005-function-builds-cleanup', '007-function-build-quota-wait',
      '011-function-background-calls']) {
      await pool.query(readFileSync(new URL(`../../migrations/${name}.sql`, import.meta.url), 'utf8'));
    }
    await pool.query('CREATE TABLE fn_activations (activation_id TEXT)');
    await pool.query(readFileSync(new URL('../../migrations/006-native-function-settings.sql', import.meta.url), 'utf8'));
    await pool.query(`CREATE TABLE fn_action_versions (version_id text PRIMARY KEY, resource_id text, tenant_id text, version_number int,
      status text, timeout_ms int, memory_mb int, plain_settings jsonb, activated_at timestamptz, updated_at timestamptz)`);
    await pool.query(readFileSync(new URL('../../migrations/008-function-preparations.sql', import.meta.url), 'utf8'));
    await run(pool);
  } finally {
    await pool?.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  }
}
const postgres = (name, run) => test(name, { skip: !process.env.DATABASE_URL && 'PostgreSQL unavailable' }, () => database(run));

// A store for fnDeploy: workspaces w1 and w2 belong to t1, w3 to t2; Functions live in fn_actions.
function fakeStore(pool) {
  const workspaces = { w1: { id: 'w1', tenant_id: TENANT }, w2: { id: 'w2', tenant_id: TENANT }, w3: { id: 'w3', tenant_id: 't2' } };
  return {
    getWorkspace: async (_p, id) => workspaces[id] ?? null,
    getFnAction: async (_p, id, tenant) => (await pool.query('SELECT * FROM fn_actions WHERE resource_id=$1 AND ($2::text IS NULL OR tenant_id=$2)', [id, tenant])).rows[0] ?? null,
    getFnActionByName: async (_p, ws, name, tenant) => (await pool.query('SELECT * FROM fn_actions WHERE workspace_id=$1 AND action_name=$2 AND tenant_id=$3', [ws, name, tenant])).rows[0] ?? null,
    countTenantFunctions: async () => 0,
    upsertFnAction: async (db, a) => (await db.query(`INSERT INTO fn_actions (resource_id, tenant_id, workspace_id, action_name, source_code, runtime, entrypoint)
      VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (resource_id) DO UPDATE SET source_code=EXCLUDED.source_code, runtime=EXCLUDED.runtime, entrypoint=EXCLUDED.entrypoint, version=fn_actions.version+1
      RETURNING *`, [a.resourceId, a.tenantId, a.workspaceId, a.actionName, a.sourceCode, a.runtime, a.entrypoint])).rows[0],
  };
}
function context(pool, overrides = {}) {
  return { pool, env, store: fakeStore(pool), identity: identity(), functionSecretLockHeld: true, quotaOptions: { load: async () => { throw new Error('no governance'); } },
    knativeRuntime: { functionsEnabled: true, status: () => ({}), canServeWorkloads: () => true },
    deployKnativeService() { throw new Error('native Python must not touch Knative'); }, ...overrides };
}
const deployBody = (name, code = source, workspaceId = 'w1') => ({ workspaceId, actionName: name, source: { inlineCode: code }, execution: { runtime: 'python:3.12', entrypoint: 'handle' } });
const post = (pool, name, code, overrides = {}) => FN_HANDLERS.fnDeploy(context(pool, { params: {}, body: deployBody(name, code, overrides.workspaceId), ...overrides }));
const count = async (pool, table = 'function_builds') => Number((await pool.query(`SELECT count(*) FROM ${table}`)).rows[0].count);
const statuses = async pool => (await pool.query('SELECT function_id, status FROM function_builds ORDER BY created_at, build_id')).rows;
const getBuilds = (pool, actionId, buildId, overrides = {}) => FN_HANDLERS.fnBuilds(context(pool, { params: { actionId, buildId }, ...overrides }));
const newRunner = (pool, kube, options = {}) => createBuildRunner({ pool, env, request: kube.request, graceMs: 0, ...options });

test('the Job spec carries every confinement setting', () => {
  const spec = buildJobSpec({ build_id: 'bld_0123456789abcdef01234567', language: 'python' }, buildJobConfig(env, 'CA'));
  assert.equal(spec.metadata.namespace, 'fn-builds');
  assert.equal(spec.spec.activeDeadlineSeconds, 420);
  assert.equal(spec.spec.ttlSecondsAfterFinished, 600);
  assert.equal(spec.spec.backoffLimit, 0);
  const pod = spec.spec.template.spec;
  assert.equal(pod.automountServiceAccountToken, false);
  assert.equal(pod.restartPolicy, 'Never');
  assert.deepEqual(pod.securityContext.seccompProfile, { type: 'RuntimeDefault' });
  assert.equal(pod.securityContext.runAsNonRoot, true);
  const [build] = pod.initContainers;
  const [upload] = pod.containers;
  assert.deepEqual(build.args, ['build', '--language', 'python', '--in', '/in', '--out', '/out']);
  assert.deepEqual(upload.args.slice(0, 2), ['upload', '--out']);
  assert.ok(upload.args.includes('--token-file') && upload.args.includes('--ca-file'));
  assert.ok(upload.args.includes('http://127.0.0.1:1/v1/internal/function-builds/bld_0123456789abcdef01234567/result'));
  for (const container of [build, upload]) {
    assert.equal(container.image, IMAGE);
    assert.equal(container.securityContext.readOnlyRootFilesystem, true);
    assert.equal(container.securityContext.allowPrivilegeEscalation, false);
    assert.equal(container.securityContext.runAsNonRoot, true);
    assert.notEqual(container.securityContext.runAsUser, 0);
    assert.deepEqual(container.securityContext.capabilities, { drop: ['ALL'] });
    assert.deepEqual(container.securityContext.seccompProfile, { type: 'RuntimeDefault' });
    for (const kind of ['limits', 'requests']) for (const resource of ['cpu', 'memory', 'ephemeral-storage']) assert.ok(container.resources[kind][resource], `${kind}.${resource}`);
  }
  // only the upload container sees the token
  const tokenMounts = [build, upload].filter(c => c.volumeMounts.some(m => m.name === 'token'));
  assert.deepEqual(tokenMounts.map(c => c.name), ['upload']);
  const mounts = c => Object.fromEntries(c.volumeMounts.map(m => [m.mountPath, m.name]));
  for (const path of ['/work', '/tmp', '/out']) assert.ok(mounts(build)[path] && !build.volumeMounts.find(m => m.mountPath === path).readOnly, `build ${path}`);
  assert.equal(mounts(upload)['/work'], undefined);
  assert.notEqual(mounts(upload)['/tmp'], mounts(build)['/tmp']);
  assert.ok(pod.volumes.every(volume => volume.emptyDir?.sizeLimit || volume.configMap || volume.secret));
  assert.throws(() => buildJobConfig({ ...env, FUNCTIONS_BUILDER_IMAGE: 'registry.example/builder:latest' }), { code: 'BUILD_CONFIG_INVALID' });
});

test('FUNCTIONS_BUILD_UPLOAD_HOST_IP adds exactly one host alias and keeps the upload host name', () => {
  const build = { build_id: 'bld_0123456789abcdef01234567', language: 'python' };
  for (const ip of ['10.0.0.7', 'fd00::1']) {
    const spec = buildJobSpec(build, buildJobConfig({ ...env, FUNCTIONS_BUILD_UPLOAD_URL_BASE: 'https://uploads.falcone.svc:8443/', FUNCTIONS_BUILD_UPLOAD_HOST_IP: ip }, 'CA'));
    const pod = spec.spec.template.spec;
    assert.deepEqual(pod.hostAliases, [{ ip, hostnames: ['uploads.falcone.svc'] }]);
    const { args } = pod.containers[0];
    assert.equal(args[args.indexOf('--url') + 1], 'https://uploads.falcone.svc:8443/v1/internal/function-builds/bld_0123456789abcdef01234567/result');
  }
});

test('without FUNCTIONS_BUILD_UPLOAD_HOST_IP the pod has no hostAliases field', () => {
  const spec = buildJobSpec({ build_id: 'bld_0123456789abcdef01234567', language: 'python' }, buildJobConfig(env, 'CA'));
  assert.equal('hostAliases' in spec.spec.template.spec, false);
});

test('an invalid FUNCTIONS_BUILD_UPLOAD_HOST_IP fails as BUILD_CONFIG_INVALID and creates no Job', () => {
  // buildJobConfig runs before createBuildJob, so a refused value never reaches the Kubernetes API.
  for (const bad of ['not-an-ip', '999.1.1.1', 'example.com', '10.0.0.1/24']) {
    assert.throws(() => buildJobConfig({ ...env, FUNCTIONS_BUILD_UPLOAD_HOST_IP: bad }), { code: 'BUILD_CONFIG_INVALID' });
  }
});

postgres('a runner tick with an invalid FUNCTIONS_BUILD_UPLOAD_HOST_IP records BUILD_CONFIG_INVALID and creates no Job', async pool => {
  const kube = fakeKube();
  const created = await post(pool, 'hello');
  await newRunner(pool, kube, { env: { ...env, FUNCTIONS_BUILD_UPLOAD_HOST_IP: 'not-an-ip' } }).tick();
  const build = (await getBuilds(pool, created.body.resourceId, created.body.buildId)).body;
  assert.deepEqual([build.status, build.code], ['failed', 'BUILD_CONFIG_INVALID']);
  assert.equal(kube.jobs().length, 0);
  assert.equal(kube.calls.filter(c => c.method === 'POST').length, 0);
});

postgres('POST and PATCH create builds; a build publishes a native revision that is eligible without an allow list', async pool => {
  const kube = fakeKube();
  const upload = await uploadServer(pool);
  try {
    const created = await post(pool, 'hello');
    assert.equal(created.statusCode, 202, JSON.stringify(created.body));
    assert.match(created.body.buildId, /^bld_[0-9a-f]{24}$/);
    const fn = created.body.resourceId;
    assert.deepEqual(await statuses(pool), [{ function_id: fn, status: 'queued' }]);
    const runner = newRunner(pool, kube);
    await runner.tick();
    assert.equal((await getBuilds(pool, fn, created.body.buildId)).body.status, 'building');
    const [job] = kube.jobs();
    assert.equal(job.spec.activeDeadlineSeconds, 420);
    const name = job.metadata.name;
    for (const kind of ['configmaps', 'secrets']) {
      const owned = kube.objects.get(`${kind}/fn-builds/${name}`);
      assert.equal(owned.metadata.ownerReferences[0].uid, job.metadata.uid, `${kind} owned by the Job`);
    }
    assert.equal(kube.objects.get(`configmaps/fn-builds/${name}`).data['source.py'], source);
    assert.equal(await nativeEligible(pool, env, { tenantId: TENANT, workspaceId: 'w1', resourceId: fn }), false);
    const answer = await runBuilder(kube, upload, name);
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    const build = (await getBuilds(pool, fn, created.body.buildId)).body;
    assert.equal(build.status, 'succeeded');
    assert.match(build.revisionId, /^python-/);
    const scope = { tenant_id: TENANT, workspace_id: 'w1', function_id: fn };
    assert.equal((await createActiveRevisionBinding(pool).read(scope)).revision_id, build.revisionId);
    const selection = (await pool.query('SELECT backend, target_mode FROM function_backend_selections WHERE resource_id=$1', [fn])).rows[0];
    assert.deepEqual(selection, { backend: 'native', target_mode: 'wasm' });
    assert.equal(await nativeEligible(pool, env, { tenantId: TENANT, workspaceId: 'w1', resourceId: fn }), true);
    // grants come from Falcone for this Function, never from the upload
    const manifest = (await pool.query('SELECT runtime_manifest FROM function_revisions WHERE function_id=$1', [fn])).rows[0].runtime_manifest;
    assert.ok(manifest.grants.length === 3 && manifest.grants[0].scope.prefixes[0].includes(`/${TENANT}/w1/${fn}`));
    // a Function that is not built from source stays refused
    assert.equal(await nativeEligible(pool, env, { tenantId: TENANT, workspaceId: 'w1', resourceId: 'other' }), false);
    assert.equal(await nativeEligible(pool, { ...env, FUNCTIONS_SOURCE_BUILD: 'off' }, { tenantId: TENANT, workspaceId: 'w1', resourceId: fn }), false);
    assert.equal(await nativeEligible(pool, { ...env, FUNCTIONS_NATIVE_ALPHA_ALLOWLIST: fn, FUNCTIONS_SOURCE_BUILD: 'off' }, { tenantId: TENANT, workspaceId: 'w1', resourceId: fn }), true);
    // A settings-only PATCH rebuilds while the existing revision continues serving.
    const changedSettings = deployBody('hello', source);
    changedSettings.execution.environment = { COLOR: 'blue' };
    const patched = await FN_HANDLERS.fnDeploy(context(pool, { params: { actionId: fn }, body: changedSettings }));
    assert.equal(patched.statusCode, 202);
    assert.match(patched.body.buildId, /^bld_/);
    assert.notEqual(patched.body.buildId, created.body.buildId);
    assert.equal(await count(pool), 2);
    // the previous revision keeps serving while the new build is unfinished
    assert.equal((await createActiveRevisionBinding(pool).read(scope)).revision_id, build.revisionId);
    const list = (await getBuilds(pool, fn)).body;
    assert.equal(list.items.length, 2);
    assert.equal(list.items[0].previousVersionServing, true);
    assert.equal(list.servingRevisionId, build.revisionId);
  } finally { await upload.close(); }
});

postgres('a user error stores code, message and line and publishes nothing', async pool => {
  const kube = fakeKube();
  const upload = await uploadServer(pool);
  try {
    const { body } = await post(pool, 'broken', 'def handle(:\n');
    await newRunner(pool, kube).tick();
    const answer = await runBuilder(kube, upload, kube.jobs()[0].metadata.name, 'syntax');
    assert.equal(answer.status, 200);
    const build = (await getBuilds(pool, body.resourceId, body.buildId)).body;
    assert.deepEqual([build.status, build.code, build.message, build.line, build.revisionId], ['failed', 'SYNTAX_ERROR', 'invalid syntax', 2, null]);
    assert.equal(await count(pool, 'function_revisions'), 0);
    assert.equal(await count(pool, 'function_backend_selections'), 0);
    // the same token cannot be used again
    const token = kube.objects.get(`secrets/fn-builds/${kube.jobs()[0].metadata.name}`).stringData.token;
    const again = await postResult(`${upload.url}/v1/internal/function-builds/${body.buildId}/result`, token, builderOutput(kube, kube.jobs()[0].metadata.name));
    assert.equal(again.status, 401);
    assert.equal((await getBuilds(pool, body.resourceId, body.buildId)).body.status, 'failed');
  } finally { await upload.close(); }
});

postgres('a Job that disappears or ends without a result fails as BUILDER_LOST, also after a control-plane restart', async pool => {
  const kube = fakeKube();
  const a = await post(pool, 'a');
  const b = await post(pool, 'b');
  await newRunner(pool, kube).tick();
  assert.equal(kube.jobs().length, 1, 'one build per workspace at a time');
  kube.vanish(kube.jobs()[0].metadata.name);
  // "restart": a brand-new runner knows nothing but the database
  await newRunner(pool, kube).tick();
  const lost = (await getBuilds(pool, a.body.resourceId, a.body.buildId)).body;
  assert.deepEqual([lost.status, lost.code], ['failed', 'BUILDER_LOST']);
  // the same tick then starts the queued build; its Job ends with no upload
  assert.equal(kube.jobs().length, 1);
  kube.end(kube.jobs()[0].metadata.name, 'Failed');
  await newRunner(pool, kube).tick();
  const second = (await getBuilds(pool, b.body.resourceId, b.body.buildId)).body;
  assert.deepEqual([second.status, second.code], ['failed', 'BUILDER_LOST']);
  assert.match(second.message, /did not deliver a result/);
});

postgres('a restart during a build keeps a live build and still accepts its upload', async pool => {
  const kube = fakeKube();
  const upload = await uploadServer(pool);
  try {
    const { body } = await post(pool, 'steady');
    await newRunner(pool, kube, { graceMs: 30000 }).tick();
    await newRunner(pool, kube, { graceMs: 30000 }).tick(); // second process after the restart
    assert.equal(kube.jobs().length, 1);
    assert.equal((await getBuilds(pool, body.resourceId, body.buildId)).body.status, 'building');
    assert.equal((await runBuilder(kube, upload, kube.jobs()[0].metadata.name)).status, 200);
    assert.equal((await getBuilds(pool, body.resourceId, body.buildId)).body.status, 'succeeded');
  } finally { await upload.close(); }
});

postgres('a newer deploy supersedes an unfinished build: Job deleted, upload refused, last good revision keeps serving', async pool => {
  const kube = fakeKube();
  const upload = await uploadServer(pool);
  try {
    const first = await post(pool, 'fn');
    const fn = first.body.resourceId;
    const runner = newRunner(pool, kube);
    await runner.tick();
    await runBuilder(kube, upload, kube.jobs()[0].metadata.name, 'ok', 1);
    const good = (await getBuilds(pool, fn, first.body.buildId)).body.revisionId;
    const second = await FN_HANDLERS.fnDeploy(context(pool, { params: { actionId: fn }, functionBuildRunner: runner, body: deployBody('fn', source + '# two') }));
    await runner.tick();
    const old = kube.jobs().find(j => j.metadata.labels['falcone.io/function-build'] === second.body.buildId);
    const oldToken = kube.objects.get(`secrets/fn-builds/${old.metadata.name}`).stringData.token;
    const third = await FN_HANDLERS.fnDeploy(context(pool, { params: { actionId: fn }, functionBuildRunner: runner, body: deployBody('fn', source + '# three') }));
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(kube.objects.has(`jobs/fn-builds/${old.metadata.name}`), false, 'superseded Job deleted');
    assert.equal(kube.objects.has(`secrets/fn-builds/${old.metadata.name}`), false);
    const superseded = (await getBuilds(pool, fn, second.body.buildId)).body;
    assert.deepEqual([superseded.status, superseded.code], ['failed', 'SUPERSEDED']);
    const refused = await postResult(`${upload.url}/v1/internal/function-builds/${second.body.buildId}/result`, oldToken,
      { result: { version: 1, status: 'failed', code: 'X', message: 'x' } });
    assert.equal(refused.status, 401);
    assert.equal((await createActiveRevisionBinding(pool).read({ tenant_id: TENANT, workspace_id: 'w1', function_id: fn })).revision_id, good);
    assert.notEqual(third.body.buildId, second.body.buildId);
  } finally { await upload.close(); }
});

postgres('at most 2 builds run at once and 1 per workspace; the rest wait as queued', async pool => {
  const kube = fakeKube();
  const upload = await uploadServer(pool);
  try {
    const a1 = await post(pool, 'a1', source, { workspaceId: 'w1' });
    const a2 = await post(pool, 'a2', source, { workspaceId: 'w1' });
    const b1 = await post(pool, 'b1', source, { workspaceId: 'w2', identity: identity({ workspaceId: 'w2', workspaceIds: ['w2'] }) });
    const b2 = await post(pool, 'b2', source, { workspaceId: 'w2', identity: identity({ workspaceId: 'w2', workspaceIds: ['w2'] }) });
    assert.equal(a1.statusCode, 202); assert.equal(b2.statusCode, 202);
    const runner = newRunner(pool, kube);
    await runner.tick();
    const state = async () => Object.fromEntries((await pool.query('SELECT build_id, status FROM function_builds')).rows.map(r => [r.build_id, r.status]));
    let now = await state();
    assert.deepEqual([now[a1.body.buildId], now[a2.body.buildId], now[b1.body.buildId], now[b2.body.buildId]], ['building', 'queued', 'building', 'queued']);
    assert.equal(kube.jobs().length, 2);
    await runBuilder(kube, upload, `fnbuild-${a1.body.buildId.slice(4)}`);
    await runner.tick();
    now = await state();
    assert.equal(now[a1.body.buildId], 'succeeded');
    assert.equal(now[a2.body.buildId], 'building');
    assert.equal(now[b2.body.buildId], 'queued');
    assert.equal(kube.jobs().filter(j => !j.status).length, 2);
    // a third workspace cannot exceed the global limit of 2
    const c1 = await post(pool, 'c1', source, { workspaceId: 'w3', identity: identity({ tenantId: 't2', workspaceId: 'w3', workspaceIds: ['w3'] }) });
    await runner.tick();
    assert.equal((await state())[c1.body.buildId], 'queued');
  } finally { await upload.close(); }
});

postgres('a wrong, reused, expired or other build\'s token is refused; a repeat after success is refused', async pool => {
  const kube = fakeKube();
  const upload = await uploadServer(pool);
  try {
    const a = await post(pool, 'a', source, { workspaceId: 'w1' });
    const b = await post(pool, 'b', source, { workspaceId: 'w2', identity: identity({ workspaceId: 'w2', workspaceIds: ['w2'] }) });
    await newRunner(pool, kube).tick();
    const nameA = `fnbuild-${a.body.buildId.slice(4)}`;
    const nameB = `fnbuild-${b.body.buildId.slice(4)}`;
    const tokenOf = name => kube.objects.get(`secrets/fn-builds/${name}`).stringData.token;
    const url = id => `${upload.url}/v1/internal/function-builds/${id}/result`;
    const output = builderOutput(kube, nameA);
    assert.equal((await postResult(url(a.body.buildId), 'wrong-token', output)).status, 401);
    assert.equal((await postResult(url(a.body.buildId), tokenOf(nameB), output)).status, 401, 'another build\'s token');
    assert.equal((await postResult(url('bld_unknown'), tokenOf(nameA), output)).status, 401);
    const noAuth = await fetch(url(a.body.buildId), { method: 'POST' });
    assert.equal(noAuth.status, 401);
    // expiry follows the deadline
    await pool.query(`UPDATE function_builds SET upload_token_expires_at = NOW() - interval '1 second' WHERE build_id=$1`, [b.body.buildId]);
    const expired = await postResult(url(b.body.buildId), tokenOf(nameB), builderOutput(kube, nameB));
    assert.deepEqual([expired.status, expired.body.code], [401, 'UPLOAD_TOKEN_EXPIRED']);
    assert.equal((await pool.query('SELECT status FROM function_builds WHERE build_id=$1', [b.body.buildId])).rows[0].status, 'building');
    assert.equal(await count(pool, 'function_revisions'), 0);
    // oversized pieces
    const huge = await postResult(url(a.body.buildId), tokenOf(nameA), { ...output, component: Buffer.alloc(40 * 1048576) });
    assert.equal(huge.status, 413);
    assert.equal((await pool.query('SELECT status FROM function_builds WHERE build_id=$1', [a.body.buildId])).rows[0].status, 'failed');
  } finally { await upload.close(); }
  // success, then the same upload again: the one-time token is spent, so the retry is refused
  const kube2 = fakeKube();
  const upload2 = await uploadServer(pool);
  try {
    const c = await post(pool, 'c', source, { workspaceId: 'w1' });
    await newRunner(pool, kube2).tick();
    const name = `fnbuild-${c.body.buildId.slice(4)}`;
    const token = kube2.objects.get(`secrets/fn-builds/${name}`).stringData.token;
    const url = `${upload2.url}/v1/internal/function-builds/${c.body.buildId}/result`;
    const output = builderOutput(kube2, name, 'ok', 5);
    const first = await postResult(url, token, output);
    assert.equal(first.status, 200);
    assert.equal((await postResult(url, token, output)).status, 401);
    assert.equal((await postResult(url, token, builderOutput(kube2, name, 'ok', 6))).status, 401);
    await pool.query(`UPDATE function_builds SET upload_token_expires_at = NOW() - interval '1 second' WHERE build_id=$1`, [c.body.buildId]);
    assert.equal((await postResult(url, token, output)).status, 401);
    assert.equal(await count(pool, 'function_revisions'), 1);
  } finally { await upload2.close(); }
});

postgres('an upload just after the build deadline is refused without touching the stored expiry', async pool => {
  const kube = fakeKube();
  let offsetMs = 0;
  const upload = await uploadServer(pool, { clock: () => new Date(Date.now() + offsetMs) });
  try {
    const a = await post(pool, 'late', source, { workspaceId: 'w1' });
    await newRunner(pool, kube).tick();
    const row = (await pool.query('SELECT started_at, upload_token_expires_at FROM function_builds WHERE build_id=$1', [a.body.buildId])).rows[0];
    assert.equal(new Date(row.upload_token_expires_at).getTime() - new Date(row.started_at).getTime(), 420_000);
    const name = `fnbuild-${a.body.buildId.slice(4)}`;
    const token = kube.objects.get(`secrets/fn-builds/${name}`).stringData.token;
    const url = `${upload.url}/v1/internal/function-builds/${a.body.buildId}/result`;
    offsetMs = new Date(row.started_at).getTime() - Date.now() + 421_000;
    const late = await postResult(url, token, builderOutput(kube, name));
    assert.deepEqual([late.status, late.body.code], [401, 'UPLOAD_TOKEN_EXPIRED']);
    assert.equal(await count(pool, 'function_revisions'), 0);
  } finally { await upload.close(); }
});

postgres('rebuilding a previously published revision (A, B, A) activates it again', async pool => {
  const kube = fakeKube();
  const upload = await uploadServer(pool);
  try {
    const runner = newRunner(pool, kube);
    const first = await post(pool, 'abx', source);
    const fn = first.body.resourceId;
    const publish = async (code, n, buildId) => {
      await runner.tick();
      const job = kube.jobs().find(j => j.metadata.labels['falcone.io/function-build'] === buildId);
      const answer = await runBuilder(kube, upload, job.metadata.name, 'ok', n);
      assert.equal(answer.status, 200, JSON.stringify(answer.body));
      return answer.body.revisionId;
    };
    const scope = { tenant_id: TENANT, workspace_id: 'w1', function_id: fn };
    const a = await publish(source, 1, first.body.buildId);
    const second = await FN_HANDLERS.fnDeploy(context(pool, { params: { actionId: fn }, functionBuildRunner: runner, body: deployBody('abx', source + '# b') }));
    const b = await publish(source + '# b', 2, second.body.buildId);
    assert.notEqual(a, b);
    assert.equal((await createActiveRevisionBinding(pool).read(scope)).revision_id, b);
    const third = await FN_HANDLERS.fnDeploy(context(pool, { params: { actionId: fn }, functionBuildRunner: runner, body: deployBody('abx', source) }));
    const again = await publish(source, 1, third.body.buildId);
    assert.equal(again, a);
    assert.equal((await createActiveRevisionBinding(pool).read(scope)).revision_id, a);
  } finally { await upload.close(); }
});

postgres('a superseded Job whose DELETE fails keeps its capacity and is deleted after a restart', async pool => {
  const kube = fakeKube();
  const first = await post(pool, 'fn');
  const fn = first.body.resourceId;
  await newRunner(pool, kube).tick();
  assert.equal(kube.jobs().length, 1);
  const realRequest = kube.request;
  let failing = true;
  const flaky = (method, path, body) => failing && method === 'DELETE' ? Promise.reject(new Error('apiserver down')) : realRequest(method, path, body);
  const runner = createBuildRunner({ pool, env, request: flaky, graceMs: 0 });
  const second = await FN_HANDLERS.fnDeploy(context(pool, { params: { actionId: fn }, functionBuildRunner: runner, body: deployBody('fn', source + '# two') }));
  await runner.tick();
  assert.equal(kube.jobs().length, 1, 'old Job still running');
  assert.equal((await getBuilds(pool, fn, second.body.buildId)).body.status, 'queued', 'replacement waits: capacity is retained');
  await runner.tick(); // the first process's background ticks must end (still failing) before the restart
  failing = false;
  await createBuildRunner({ pool, env, request: flaky, graceMs: 0 }).tick(); // a fresh runner, as after a restart
  assert.equal((await getBuilds(pool, fn, second.body.buildId)).body.status, 'building');
  assert.deepEqual(kube.jobs().map(j => j.metadata.labels['falcone.io/function-build']), [second.body.buildId]);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM function_builds WHERE cleanup_pending')).rows[0].n, 0);
});

postgres('a Job creation delayed past a supersession cannot leak: capacity is held and the late Job is deleted', async pool => {
  const kube = fakeKube();
  const first = await post(pool, 'fn');
  const fn = first.body.resourceId;
  let release;
  let reached;
  const paused = new Promise(resolve => { reached = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const slow = async (method, path, body) => {
    if (method === 'POST' && /jobs/.test(path)) { reached(); await gate; }
    return kube.request(method, path, body);
  };
  const runnerA = createBuildRunner({ pool, env, request: slow, graceMs: 0 });
  const runnerB = newRunner(pool, kube);
  const tickA = runnerA.tick();
  await paused;
  const second = await FN_HANDLERS.fnDeploy(context(pool, { params: { actionId: fn }, functionBuildRunner: runnerB, body: deployBody('fn', source + '# two') }));
  await runnerB.tick();
  assert.equal((await getBuilds(pool, fn, second.body.buildId)).body.status, 'queued', 'capacity is held while the creation is in flight');
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM function_builds WHERE cleanup_pending')).rows[0].n, 1);
  release();
  await tickA;
  await runnerB.tick();
  assert.deepEqual(kube.jobs().map(j => j.metadata.labels['falcone.io/function-build']), [second.body.buildId]);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM function_builds WHERE cleanup_pending')).rows[0].n, 0);
});

postgres('the real server hands the upload route a boundary with its original case', async pool => {
  // The server module builds its pool from the environment at import: point it at this test's schema.
  process.env.PGOPTIONS = `-c search_path=${(await pool.query('SHOW search_path')).rows[0].search_path.replaceAll('"', '').replaceAll(' ', '')}`;
  const { server, loadRoutes } = await import('../../server.mjs');
  await loadRoutes();
  const saved = { ...process.env };
  Object.assign(process.env, { FUNCTIONS_SOURCE_BUILD: 'beta', FUNCTIONS_NATIVE_ALPHA: 'true', FUNCTIONS_INSTALLATION_SCOPE: 'non-production' });
  try {
  if (!server.listening) await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const token = 'mixed-case-boundary-token';
    const buildId = 'bld_aaaaaaaaaaaaaaaaaaaaaaaa';
    await pool.query(`INSERT INTO function_builds (build_id, tenant_id, workspace_id, function_id, language, source_digest, entrypoint, status,
      upload_token_hash, upload_token_expires_at) VALUES ($1,$2,'w1','fn_x','python','sha256:x','handle','building',$3, NOW() + interval '5 minutes')`,
    [buildId, TENANT, createHash('sha256').update(token).digest('hex')]);
    const boundary = 'FalconeBoundaryABC';
    const body = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="result.json"; filename="result.json"\r\nContent-Type: application/json\r\n\r\n`
      + `${JSON.stringify({ version: 1, status: 'failed', code: 'SYNTAX_ERROR', message: 'bad', line: 1 })}\r\n--${boundary}--\r\n`);
    const response = await fetch(`http://127.0.0.1:${server.address().port}/v1/internal/function-builds/${buildId}/result`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': `multipart/form-data; boundary=${boundary}` }, body });
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal((await pool.query('SELECT status, code FROM function_builds WHERE build_id=$1', [buildId])).rows[0].code, 'SYNTAX_ERROR');
  } finally {
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
    for (const key of ['FUNCTIONS_SOURCE_BUILD', 'FUNCTIONS_NATIVE_ALPHA', 'FUNCTIONS_INSTALLATION_SCOPE']) {
      if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
    }
  }
});

postgres('another tenant and a sibling workspace see and change nothing; a non-tester creates nothing', async pool => {
  const mine = await post(pool, 'mine');
  const fn = mine.body.resourceId;
  const rows = async () => (await pool.query('SELECT * FROM function_builds ORDER BY build_id')).rows;
  const before = await rows();
  const foreignTenant = identity({ tenantId: 't2', workspaceId: 'w3', workspaceIds: ['w3'], sub: 'u-x' });
  const sibling = identity({ workspaceId: 'w2', workspaceIds: ['w2'], sub: 'u-y' });
  for (const who of [foreignTenant, sibling]) {
    assert.equal((await getBuilds(pool, fn, undefined, { identity: who })).statusCode, 404);
    assert.equal((await getBuilds(pool, fn, mine.body.buildId, { identity: who })).statusCode, 404);
    const change = await FN_HANDLERS.fnDeploy(context(pool, { identity: who, params: { actionId: fn }, body: deployBody('mine', source + '# hijack') }));
    assert.ok([403, 404].includes(change.statusCode), String(change.statusCode));
  }
  assert.deepEqual(await rows(), before);
  assert.equal((await pool.query('SELECT source_code FROM fn_actions WHERE resource_id=$1', [fn])).rows[0].source_code, source);
  // a build id of another Function is not readable through this Function's path
  const other = await post(pool, 'other');
  assert.equal((await getBuilds(pool, fn, other.body.buildId)).statusCode, 404);
  // a viewer may read builds but not deploy
  const viewer = identity({ roles: ['workspace_viewer'], username: 'tess', sub: 'u-v' });
  assert.equal((await getBuilds(pool, fn, undefined, { identity: viewer })).statusCode, 200);
  assert.equal((await FN_HANDLERS.fnDeploy(context(pool, { identity: viewer, params: {}, body: deployBody('viewer-fn') }))).statusCode, 403);
  // a non-tester is refused with the clear code and nothing is created
  const countBuilds = await count(pool); const countFns = await count(pool, 'fn_actions');
  const refused = await post(pool, 'nope', source, { identity: identity({ username: 'mallory', sub: 'u-m' }) });
  assert.deepEqual([refused.statusCode, refused.body.code], [403, 'SOURCE_BUILD_NOT_ALLOWED']);
  assert.match(refused.body.message, /testers/);
  assert.equal(await count(pool), countBuilds);
  assert.equal(await count(pool, 'fn_actions'), countFns);
});

postgres('with the switch off nothing changes', async pool => {
  const off = { ...env, FUNCTIONS_SOURCE_BUILD: 'off' };
  for (const e of [off, { ...env, FUNCTIONS_INSTALLATION_SCOPE: 'production' }, { ...env, FUNCTIONS_NATIVE_ALPHA: 'false' }, { ...env, FUNCTIONS_SOURCE_BUILD: undefined }]) {
    const result = await post(pool, 'plain', source, { env: e, identity: identity({ username: 'mallory' }), deployKnativeService: async () => {} });
    assert.equal(result.statusCode, 202, JSON.stringify(result.body));
    assert.equal('buildId' in result.body, false);
    assert.equal((await getBuilds(pool, result.body.resourceId, undefined, { env: e })).statusCode, 404);
  }
  assert.equal(await count(pool), 0);
  const upload = await uploadServer(pool, { env: off });
  try {
    const response = await fetch(`${upload.url}/v1/internal/function-builds/bld_x/result`, { method: 'POST', headers: { authorization: 'Bearer x' } });
    assert.equal(response.status, 404);
  } finally { await upload.close(); }
});

postgres('an upload publishes under a restricted database role that is subject to row-level security', async pool => {
  const schema = (await pool.query('SELECT current_schema() AS s')).rows[0].s;
  const role = `sb_restricted_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
  await pool.query(`CREATE ROLE ${role} NOSUPERUSER NOBYPASSRLS NOLOGIN`);
  let restricted;
  const kube = fakeKube();
  let upload;
  try {
    await pool.query(`GRANT USAGE ON SCHEMA ${schema} TO ${role}`);
    await pool.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA ${schema} TO ${role}`);
    restricted = new pg.Pool({ connectionString: process.env.DATABASE_URL, options: `-c search_path=${schema},public -c role=${role}` });
    // Without scope the restricted role cannot write a selection: proves the policy is in force here.
    await assert.rejects(restricted.query(`INSERT INTO function_backend_selections (tenant_id, workspace_id, resource_id, backend, target_mode, generation, actor)
      VALUES ('t','w','r','native','wasm',1,'x')`), { code: '42501' });
    upload = await uploadServer(restricted);
    const created = await post(pool, 'hello');
    assert.equal(created.statusCode, 202, JSON.stringify(created.body));
    await newRunner(pool, kube).tick();
    const name = kube.jobs()[0].metadata.name;
    const answer = await runBuilder(kube, upload, name);
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    assert.equal((await getBuilds(pool, created.body.resourceId, created.body.buildId)).body.status, 'succeeded');
    const selection = (await pool.query('SELECT backend FROM function_backend_selections WHERE resource_id=$1', [created.body.resourceId])).rows[0];
    assert.equal(selection.backend, 'native');
  } finally {
    await upload?.close();
    await restricted?.end();
    await pool.query(`DROP OWNED BY ${role}`);
    await pool.query(`DROP ROLE ${role}`);
  }
});

postgres('native settings and limits are scoped, queued for rebuild and passed to the builder', async pool => {
  const kube = fakeKube();
  const body = deployBody('settings');
  body.execution.environment = { COLOR: 'blue' };
  body.execution.limits = { timeoutMs: 2000, memoryMb: 128 };
  const response = await FN_HANDLERS.fnDeploy(context(pool, { params: {}, body }));
  assert.equal(response.statusCode, 202);
  const row = (await pool.query('SELECT * FROM function_builds WHERE build_id=$1', [response.body.buildId])).rows[0];
  assert.deepEqual(row.environment, { COLOR: 'blue' });
  assert.equal(row.timeout_ms, 2000);
  assert.equal(row.memory_mb, 128);
  await newRunner(pool, kube).tick();
  const map = [...kube.objects.values()].find(object => object.kind === 'ConfigMap');
  assert.deepEqual(JSON.parse(map.data['request.json']).environment, { COLOR: 'blue' });
  for (const limits of [{ timeoutMs: 0 }, { timeoutMs: 61000 }, { memoryMb: 63 }, { memoryMb: 513 }]) {
    const invalid = deployBody('invalid');
    invalid.execution.limits = limits;
    assert.equal((await FN_HANDLERS.fnDeploy(context(pool, { params: {}, body: invalid }))).statusCode, 400);
  }
  const tooManySettings = deployBody('too-many-settings');
  tooManySettings.execution.environment = Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`A${i}`, 'value']));
  assert.equal((await FN_HANDLERS.fnDeploy(context(pool, { params: {}, body: tooManySettings }))).statusCode, 400);
  assert.equal(await count(pool), 1);
});

postgres('settings cannot be mutated without write rights or read across tenant and workspace boundaries', async pool => {
  const body = deployBody('scoped-settings');
  body.execution.environment = { COLOR: 'blue' };
  const created = await FN_HANDLERS.fnDeploy(context(pool, { params: {}, body }));
  const actionId = created.body.resourceId;
  const viewer = identity({ roles: ['workspace_viewer'] });
  const denied = await FN_HANDLERS.fnDeploy(context(pool, { params: { actionId }, body, identity: viewer }));
  assert.equal(denied.statusCode, 403);
  for (const other of [identity({ tenantId: 't2', workspaceId: 'w3', workspaceIds: ['w3'] }), identity({ workspaceId: 'w2', workspaceIds: ['w2'] }), identity({ roles: [] })]) {
    assert.equal((await FN_HANDLERS.fnActionDetail(context(pool, { params: { actionId }, identity: other }))).statusCode, 404);
    assert.equal((await FN_HANDLERS.fnDeploy(context(pool, { params: { actionId }, body, identity: other }))).statusCode, 404);
  }
  assert.equal(await count(pool), 1);
});

postgres('plain settings cannot be saved when their source build is disabled', async pool => {
  const body = deployBody('settings-disabled');
  body.execution.environment = { COLOR: 'blue' };
  const result = await FN_HANDLERS.fnDeploy(context(pool, { params: {}, body, env: { ...env, FUNCTIONS_SOURCE_BUILD: 'off' } }));
  assert.equal(result.statusCode, 400);
  assert.equal(result.body.code, 'SOURCE_BUILD_DISABLED');
  assert.equal(await count(pool, 'fn_actions'), 0);
  assert.equal(await count(pool), 0);
});

postgres('Knative Python rejects nonempty plain settings instead of dropping them', async pool => {
  for (const runtime of ['python:3.12', 'python:3.11']) {
    const body = deployBody('knative-settings');
    body.execution.runtime = runtime;
    body.execution.environment = { COLOR: 'blue' };
    const response = await FN_HANDLERS.fnDeploy(context(pool, {
      params: {}, body, env: { ...env, FUNCTIONS_NATIVE_ALPHA: 'false' },
    }));
    assert.equal(response.statusCode, 400);
    assert.equal(response.body.code, 'SETTINGS_REQUIRE_NATIVE_ENGINE');
  }
  assert.equal(await count(pool, 'fn_actions'), 0);
  assert.equal(await count(pool), 0);
});

for (const language of FUNCTION_LANGUAGES) postgres(`${language.builderLanguage} rollback rebuilds restored settings while the current revision serves`, async pool => {
  const kube = fakeKube();
  const upload = await uploadServer(pool);
  try {
    const body = { workspaceId: 'w1', actionName: 'rollback-settings',
      source: { inlineCode: language.builderLanguage === 'python' ? source : language.starterExample },
      execution: { runtime: language.runtimeIds[0], entrypoint: language.builderLanguage === 'python' ? 'handle' : language.entryPoint } };
    const created = await FN_HANDLERS.fnDeploy(context(pool, { params: {}, body }));
    const fn = created.body.resourceId;
    const runner = newRunner(pool, kube);
    await runner.tick();
    assert.equal((await runBuilder(kube, upload, kube.jobs()[0].metadata.name)).status, 200);
    const scope = { tenant_id: TENANT, workspace_id: 'w1', function_id: fn };
    const before = await createActiveRevisionBinding(pool).read(scope);
    const current = await fakeStore(pool).getFnAction(pool, fn, TENANT);
    const target = { ...current, version_id: 'fnv_old', version_number: 1, status: 'retained',
      source_code: language.builderLanguage === 'python' ? source : language.starterExample, plain_settings: { COLOR: 'blue' },
      memory_mb: 128, timeout_ms: 3000 };
    const store = { ...fakeStore(pool),
      listFnActionVersions: async () => [{ ...current, version_number: 2, status: 'active' }, target],
      activateFnActionVersion: async (db, _action, version) => {
        await db.query('UPDATE fn_actions SET source_code=$1, plain_settings=$2 WHERE resource_id=$3', [version.source_code, JSON.stringify(version.plain_settings), fn]);
        return version;
      },
    };
    const response = await FN_HANDLERS.fnRollback(context(pool, { store, params: { actionId: fn }, body: { versionId: target.version_id } }));
    assert.equal(response.statusCode, 202, JSON.stringify(response.body));
    assert.match(response.body.buildId, /^bld_/);
    assert.deepEqual(await createActiveRevisionBinding(pool).read(scope), before);
    await runner.tick();
    const job = kube.jobs().at(-1);
    const map = kube.objects.get(`configmaps/fn-builds/${job.metadata.name}`);
    const request = JSON.parse(map.data['request.json']);
    assert.equal(map.data[language.sourceFile], target.source_code);
    assert.deepEqual(request.environment, { COLOR: 'blue' });
    assert.deepEqual(request.limits, { timeoutMs: 3000, memoryMb: 128 });
    assert.equal((await runBuilder(kube, upload, job.metadata.name, 'ok', 2)).status, 200);
    assert.notEqual((await createActiveRevisionBinding(pool).read(scope)).revision_id, before.revision_id);
    target.plain_settings = null;
    const legacy = await FN_HANDLERS.fnRollback(context(pool, { store, params: { actionId: fn }, body: { versionId: target.version_id } }));
    assert.equal(legacy.statusCode, 202);
    assert.deepEqual((await pool.query('SELECT environment FROM function_builds WHERE build_id=$1', [legacy.body.buildId])).rows[0].environment, {});
  } finally { await upload.close(); }
});

for (const runtime of ['nodejs:22', 'typescript']) postgres(`native rollback from Python restores the ${runtime} build language`, async pool => {
  const kube = fakeKube();
  const upload = await uploadServer(pool);
  try {
    const created = await post(pool, 'rollback-language');
    const fn = created.body.resourceId;
    const runner = newRunner(pool, kube);
    await runner.tick();
    assert.equal((await runBuilder(kube, upload, kube.jobs()[0].metadata.name)).status, 200);
    const scope = { tenant_id: TENANT, workspace_id: 'w1', function_id: fn };
    const before = await createActiveRevisionBinding(pool).read(scope);
    const current = await fakeStore(pool).getFnAction(pool, fn, TENANT);
    assert.equal(current.runtime, 'python:3.12');
    const language = languageForBuild(runtime === 'typescript' ? 'typescript' : 'javascript');
    const target = { ...current, runtime, version_id: 'fnv_old', version_number: 1, status: 'retained',
      source_code: language.starterExample, entrypoint: 'main', plain_settings: {} };
    const store = { ...fakeStore(pool),
      listFnActionVersions: async () => [{ ...current, version_number: 2, status: 'active' }, target],
      activateFnActionVersion: async (db, _action, version) => {
        await db.query('UPDATE fn_actions SET runtime=$1, source_code=$2, entrypoint=$3 WHERE resource_id=$4',
          [version.runtime, version.source_code, version.entrypoint, fn]);
        return version;
      },
    };
    const response = await FN_HANDLERS.fnRollback(context(pool, { store, params: { actionId: fn }, body: { versionId: target.version_id } }));
    assert.equal(response.statusCode, 202, JSON.stringify(response.body));
    const build = (await pool.query('SELECT language FROM function_builds WHERE build_id=$1', [response.body.buildId])).rows[0];
    assert.equal(build.language, language.builderLanguage);
    assert.deepEqual(await createActiveRevisionBinding(pool).read(scope), before);
    await runner.tick();
    const job = kube.jobs().at(-1);
    const map = kube.objects.get(`configmaps/fn-builds/${job.metadata.name}`).data;
    assert.equal(JSON.parse(map['request.json']).language, language.builderLanguage);
    assert.equal(map[language.sourceFile], target.source_code);
    assert.equal(map['source.py'], undefined);
    const published = await runBuilder(kube, upload, job.metadata.name, 'ok', 2);
    assert.equal(published.status, 200, JSON.stringify(published.body));
    assert.notEqual((await createActiveRevisionBinding(pool).read(scope)).revision_id, before.revision_id);
  } finally { await upload.close(); }
});

for (const runtime of ['nodejs:18', 'nodejs:20', 'nodejs:22', 'typescript']) postgres(`${runtime} source deploy and update publish natively and a failed build keeps the serving revision`, async pool => {
  const language = runtime === 'typescript' ? 'typescript' : 'javascript';
  const kube = fakeKube();
  const upload = await uploadServer(pool);
  const body = deployBody('native-example', 'export function handle(params) { return params; }');
  body.execution.runtime = runtime;
  try {
    const created = await FN_HANDLERS.fnDeploy(context(pool, { params: {}, body }));
    assert.equal(created.statusCode, 202, JSON.stringify(created.body));
    const fn = created.body.resourceId;
    const runner = newRunner(pool, kube);
    await runner.tick();
    const name = kube.jobs()[0].metadata.name;
    const map = kube.objects.get(`configmaps/fn-builds/${name}`).data;
    assert.equal(map[languageForBuild(language).sourceFile], body.source.inlineCode);
    assert.equal(map['source.py'], undefined);
    assert.equal(JSON.parse(map['request.json']).language, language);
    assert.ok(JSON.parse(map['request.json']).limits);
    const published = await runBuilder(kube, upload, name);
    assert.equal(published.status, 200, JSON.stringify(published.body));
    const scope = { tenant_id: TENANT, workspace_id: 'w1', function_id: fn };
    const first = (await createActiveRevisionBinding(pool).read(scope)).revision_id;
    assert.match(first, /^javascript-/);
    const workerIdentity = { sub: 'worker', isServiceAccount: true, tenantId: TENANT, workspaceId: 'w1' };
    const artifacts = { env, clock, objects: upload.objects };
    const available = await listPythonComponents(pool, workerIdentity, artifacts);
    assert.equal(available.components.length, 1);
    assert.deepEqual(await fetchPythonComponent(pool, workerIdentity, scope, available.components[0].digest, artifacts), componentFor(1));

    body.source.inlineCode += '\n// updated';
    const update = await FN_HANDLERS.fnDeploy(context(pool, { params: { actionId: fn }, body }));
    assert.equal(update.statusCode, 202);
    assert.equal((await createActiveRevisionBinding(pool).read(scope)).revision_id, first);
    await runner.tick();
    const next = kube.jobs().find(job => job.metadata.name !== name).metadata.name;
    assert.equal((await runBuilder(kube, upload, next, 'ok', 2)).status, 200);
    const second = (await createActiveRevisionBinding(pool).read(scope)).revision_id;
    assert.notEqual(second, first);
    body.source.inlineCode = 'export function handle( {';
    const failed = await FN_HANDLERS.fnDeploy(context(pool, { params: { actionId: fn }, body }));
    await runner.tick();
    const failedJob = kube.jobs().find(job => ![name, next].includes(job.metadata.name)).metadata.name;
    assert.equal((await runBuilder(kube, upload, failedJob, 'syntax')).status, 200);
    assert.equal((await getBuilds(pool, fn, failed.body.buildId)).body.line, 2);
    assert.equal((await createActiveRevisionBinding(pool).read(scope)).revision_id, second);
    assert.equal(await nativeEligible(pool, env, { tenantId: TENANT, workspaceId: 'w1', resourceId: fn }), true);
  } finally { await upload.close(); }
});

for (const runtime of ['nodejs:20', 'typescript']) postgres(`${runtime} enforces tester, settings and limits gates and switch-off retains Knative`, async pool => {
  const body = deployBody('gates');
  body.execution.runtime = runtime;
  const deploy = (overrides = {}) => FN_HANDLERS.fnDeploy(context(pool, { params: {}, body, ...overrides }));
  const denied = await deploy({ identity: identity({ username: 'other' }) });
  assert.equal(denied.statusCode, 403);
  assert.equal(denied.body.code, 'SOURCE_BUILD_NOT_ALLOWED');
  body.execution.environment = { '1invalid': 'value' };
  const settings = await deploy();
  assert.equal(settings.statusCode, 400);
  assert.equal(settings.body.code, 'SETTING_NOT_ALLOWED');
  delete body.execution.environment;
  body.execution.limits = { timeoutMs: 60001 };
  assert.equal((await deploy()).statusCode, 400);
  body.execution.limits = { memoryMb: 513 };
  assert.equal((await deploy()).statusCode, 400);
  delete body.execution.limits;
  let knativeCalls = 0;
  const off = await deploy({ env: { ...env, FUNCTIONS_SOURCE_BUILD: 'off' }, deployKnativeService() { knativeCalls++; } });
  assert.equal(off.statusCode, 202);
  assert.equal(knativeCalls, 1);
  const patch = await deploy({ params: { actionId: off.body.resourceId }, identity: identity({ username: 'other' }) });
  assert.equal(patch.statusCode, 403);
  assert.equal(patch.body.code, 'SOURCE_BUILD_NOT_ALLOWED');
  body.execution.limits = { timeoutMs: 60001 };
  assert.equal((await deploy({ params: { actionId: off.body.resourceId } })).statusCode, 400);
  assert.equal(await count(pool), 0);
  assert.equal(await count(pool, 'function_backend_selections'), 0);
});

postgres('an existing Node.js Function retains its state on reads until its owner redeploys', async pool => {
  await pool.query(`INSERT INTO fn_actions (resource_id, tenant_id, workspace_id, action_name, runtime, entrypoint, source_code, ksvc_name)
    VALUES ('legacy-node','t1','w1','legacy','nodejs:20','main','exports.main = () => ({old: true})','legacy-service')`);
  const before = (await pool.query("SELECT * FROM fn_actions WHERE resource_id='legacy-node'")).rows[0];
  const st = { ...fakeStore(pool), getFnActionVersionSummary: async () => ({ activeVersionId: 'old', versionCount: 1 }),
    latestFnActivation: async () => null, listFnActions: async () => [before] };
  const detail = await FN_HANDLERS.fnActionDetail(context(pool, { params: { actionId: 'legacy-node' }, store: st }));
  assert.equal(detail.statusCode, 200);
  assert.equal(detail.body.nativeEngine, undefined);
  const inventory = await FN_HANDLERS.fnInventory(context(pool, { params: { workspaceId: 'w1' }, store: st }));
  assert.deepEqual(inventory.body.sourceLanguages.map(item => item.language), ['python', 'javascript', 'typescript', 'go', 'java', 'dotnet']);
  assert.ok(inventory.body.sourceLanguages.every(item => item.starterExample && item.entryPoint === (['go', 'dotnet'].includes(item.language) ? 'Main' : 'main')));
  assert.deepEqual((await pool.query("SELECT * FROM fn_actions WHERE resource_id='legacy-node'")).rows[0], before);
  assert.equal(await count(pool), 0);
  assert.equal(await count(pool, 'function_backend_selections'), 0);
});

postgres('a source build in a workspace without a Functions pool succeeds and reports that nothing runs it', async pool => {
  const dir = await mkdtemp(join(tmpdir(), 'functions-pools-'));
  const kube = fakeKube();
  const upload = await uploadServer(pool);
  try {
    const poolsFile = join(dir, 'pools.json');
    await writeFile(poolsFile, JSON.stringify([{ tenantId: 't2', workspaceId: 'w3', audience: 'urn:worker', poolProfile: 'pool-w3',
      workerUrl: 'https://pool-w3.example.invalid/v1/execute' }]));
    const pooled = { ...env, NATIVE_WORKER_POOLS_FILE: poolsFile };
    const created = await post(pool, 'nowhere', source, { env: pooled });
    assert.equal(created.statusCode, 202, JSON.stringify(created.body));
    const fn = created.body.resourceId;
    const runner = newRunner(pool, kube);
    await runner.tick();
    assert.equal((await runBuilder(kube, upload, kube.jobs()[0].metadata.name)).status, 200);
    const build = (await getBuilds(pool, fn, created.body.buildId, { env: pooled })).body;
    assert.equal(build.status, 'succeeded');
    assert.equal(build.noFunctionsPool, true);
    assert.match(build.notice, /nothing runs this Function yet/);
    assert.equal((await getBuilds(pool, fn, undefined, { env: pooled })).body.items[0].noFunctionsPool, true);
    const invoked = await FN_HANDLERS.fnInvoke(context(pool, { env: pooled, params: { actionId: fn }, body: {} }));
    assert.deepEqual([invoked.statusCode, invoked.body.code], [409, 'NO_FUNCTIONS_POOL']);
    // without a pools file the build answer is as before
    const plain = (await getBuilds(pool, fn, created.body.buildId)).body;
    assert.equal('noFunctionsPool' in plain || 'notice' in plain, false);
  } finally {
    await upload.close();
    await rm(dir, { recursive: true, force: true });
  }
});

postgres('an unbuilt source Function exposes build state and refuses invocation with 409', async pool => {
  const created = await post(pool, 'unbuilt');
  const id = created.body.resourceId;
  for (const status of ['queued', 'building', 'failed']) {
    await pool.query("UPDATE function_builds SET status=$1, message=$2, line=$3 WHERE function_id=$4",
      [status, status === 'failed' ? 'invalid syntax' : null, status === 'failed' ? 2 : null, id]);
    const ctx = context(pool, { params: { actionId: id, workspaceId: 'w1' } });
    ctx.store.latestFnActivation = async () => null;
    ctx.store.getFnActionVersionSummary = async () => ({ activeVersionId: 'fnv_saved_source', versionCount: 1 });
    ctx.store.listFnActions = async () => [await ctx.store.getFnAction(pool, id, TENANT)];
    ctx.store.insertFnActivation = async () => {};
    const detail = await FN_HANDLERS.fnActionDetail(ctx);
    const inventory = await FN_HANDLERS.fnInventory(ctx);
    const collection = await FN_HANDLERS.fnListActions(ctx);
    for (const action of [detail.body, inventory.body.actions[0], collection.body.items[0]]) {
      assert.equal(action.status, status === 'failed' ? 'build_failed' : 'building');
      assert.equal(action.activeVersionId, null);
      assert.equal(action.servingRevisionId, null);
      assert.equal(action.latestBuild.status, status);
      if (status === 'failed') {
        assert.equal(action.latestBuild.message, 'invalid syntax');
        assert.equal(action.latestBuild.line, 2);
      }
    }
    const row = await ctx.store.getFnAction(pool, id, TENANT);
    const result = await runAuthorizedFunction(ctx, row, { params: {}, caller: {} });
    assert.equal(result.refusal.statusCode, 409);
    assert.equal(result.refusal.body.code, 'FUNCTION_NOT_BUILT');
    assert.equal(result.refusal.body.message, 'This Function has no built version yet.');
  }
});

postgres('Knative Python keeps its serving version before and after a failed first native build', async pool => {
  const created = await post(pool, 'knative-python');
  const id = created.body.resourceId;
  await pool.query("UPDATE fn_actions SET ksvc_name='fn-old' WHERE resource_id=$1", [id]);
  await pool.query("DELETE FROM function_backend_selections WHERE resource_id=$1", [id]);
  const ctx = context(pool, { params: { actionId: id, workspaceId: 'w1' } });
  ctx.store.latestFnActivation = async () => null;
  ctx.store.getFnActionVersionSummary = async () => ({ activeVersionId: 'old-version', versionCount: 1 });
  ctx.store.listFnActions = async () => [await ctx.store.getFnAction(pool, id, TENANT)];
  await pool.query("DELETE FROM function_builds WHERE function_id=$1", [id]);
  for (const failed of [false, true]) {
    const builds = await FN_HANDLERS.fnBuilds(ctx);
    if (failed) assert.equal(builds.body.items[0].previousVersionServing, true);
    else assert.deepEqual(builds.body.items, []);
    for (const action of [(await FN_HANDLERS.fnActionDetail(ctx)).body,
      (await FN_HANDLERS.fnInventory(ctx)).body.actions[0], (await FN_HANDLERS.fnListActions(ctx)).body.items[0]]) {
      assert.equal(action.status, 'active');
      assert.equal(action.provisioning.state, 'active');
      assert.equal(action.activeVersionId, 'old-version');
      if (failed) assert.equal(action.latestBuild.previousVersionServing, true);
      else assert.equal(action.latestBuild, null);
    }
    if (!failed) await pool.query(`INSERT INTO function_builds
      (build_id,tenant_id,workspace_id,function_id,language,status,source_digest,entrypoint)
      VALUES ('bld_failed','t1','w1',$1,'python','failed','sha256:test','main')`, [id]);
  }
});
postgres('quota refusals retry until the quota wait deadline; other forbidden responses fail immediately', async pool => {
  let now = new Date();
  let refusal = Object.assign(new Error('Kubernetes lifecycle operation failed'), { code: 'KUBE_HTTP_403', quotaExceeded: true });
  let attempts = 0;
  const runner = createBuildRunner({ pool, env, clock: () => now, request: async () => { attempts++; throw refusal; } });
  await post(pool, 'quota-retry');
  await runner.tick();
  let row = (await pool.query('SELECT * FROM function_builds')).rows[0];
  assert.equal(row.status, 'queued');
  assert.equal(row.upload_token_hash, null);
  now = new Date(new Date(row.quota_refused_at).getTime() + 599_000);
  await runner.tick();
  assert.equal(attempts, 2);
  assert.equal((await pool.query('SELECT status FROM function_builds')).rows[0].status, 'queued');
  now = new Date(new Date(row.quota_refused_at).getTime() + 600_000);
  await runner.tick();
  row = (await pool.query('SELECT * FROM function_builds')).rows[0];
  assert.equal(row.status, 'failed');
  assert.equal(row.code, 'BUILDER_BUSY');
  assert.equal(attempts, 2);

  now = new Date();
  refusal = Object.assign(new Error('forbidden by RBAC'), { code: 'KUBE_HTTP_403' });
  await post(pool, 'forbidden-build');
  await runner.tick();
  row = (await pool.query("SELECT * FROM function_builds WHERE code='BUILDER_UNAVAILABLE'")).rows[0];
  assert.equal(row.status, 'failed');
});

postgres('stored successful and failed results release Jobs and their source and token objects', async pool => {
  const kube = fakeKube();
  const runner = newRunner(pool, kube);
  const upload = await uploadServer(pool);
  try {
    for (const behaviour of ['ok', 'syntax']) {
      await post(pool, `cleanup-${behaviour}`);
      await runner.tick();
      assert.equal(kube.jobs().length, 1);
      const answer = await runBuilder(kube, upload, kube.jobs()[0].metadata.name, behaviour);
      assert.equal(answer.status, 200);
      const rows = (await pool.query('SELECT * FROM function_builds WHERE cleanup_pending')).rows;
      assert.equal(rows.length, 1);
      await runner.tick();
      assert.equal(kube.objects.size, 0);
      assert.equal((await pool.query('SELECT * FROM function_builds WHERE cleanup_pending')).rows.length, 0);
    }
  } finally { await upload.close(); }
});

postgres('old builds without quota refusals start and get a full quota retry window', async pool => {
  const now = new Date();
  const kube = fakeKube();
  await post(pool, 'old-queued');
  await pool.query("UPDATE function_builds SET created_at=$1", [new Date(now.getTime() - 1_200_000)]);
  await createBuildRunner({ pool, env, clock: () => now, request: kube.request }).tick();
  assert.equal(kube.jobs().length, 1);
  assert.equal((await pool.query('SELECT status FROM function_builds')).rows[0].status, 'building');

  await post(pool, 'old-first-refusal');
  await pool.query("UPDATE function_builds SET created_at=$1 WHERE status='queued'", [new Date(now.getTime() - 1_200_000)]);
  // Release the first build's concurrency slot, as a preceding long build would.
  await pool.query("UPDATE function_builds SET status='succeeded' WHERE status='building'");
  let attempts = 0;
  const runner = createBuildRunner({ pool, env, clock: () => now, request: async () => {
    attempts++;
    throw Object.assign(new Error('Kubernetes lifecycle operation failed'), { code: 'KUBE_HTTP_403', quotaExceeded: true });
  } });
  await runner.tick();
  const row = (await pool.query("SELECT * FROM function_builds WHERE status='queued'")).rows[0];
  assert.equal(new Date(row.quota_refused_at).getTime(), now.getTime());
  await runner.tick();
  assert.equal(attempts, 2);
});

postgres('cleanup releases capacity when dependent object deletion is forbidden but the Job is gone', async pool => {
  const kube = fakeKube();
  const denied = [];
  const request = async (method, path, body) => {
    if (method === 'DELETE' && /\/(secrets|configmaps)\//.test(path)) {
      denied.push(path);
      throw Object.assign(new Error('forbidden by RBAC'), { code: 'KUBE_HTTP_403' });
    }
    return kube.request(method, path, body);
  };
  const runner = createBuildRunner({ pool, env, request });
  await post(pool, 'cleanup-rbac');
  await runner.tick();
  await pool.query("UPDATE function_builds SET status='failed', cleanup_pending=true WHERE status='building'");
  await runner.tick();
  assert.equal(denied.length, 2);
  assert.equal(kube.objects.size, 0);
  assert.equal((await pool.query('SELECT * FROM function_builds WHERE cleanup_pending')).rows.length, 0);
  await post(pool, 'after-cleanup-rbac');
  await runner.tick();
  assert.equal(kube.jobs().length, 1);
});
// ---- Go ---------------------------------------------------------------------------------------------
// The dispatcher's token issuer and the worker, answering over the global fetch.
async function withWorker(run, engine) {
  const realFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url, options) => {
    if (String(url) === dispatcher.tokenUrl) return tokenResponse();
    const request = JSON.parse(options.body);
    requests.push(request);
    if (engine && request.projection.engine_version !== engine) return workerEngineRefusal(request);
    return Response.json(workerResult(request, { statusCode: 200, body: { hello: 'world' } }));
  };
  try { await run(requests); } finally { globalThis.fetch = realFetch; }
}

// The same Function called through the public API and by a step of a flow run.
async function callBoth(pool, fn, language = languageForBuild('go'), engine) {
  const storedBefore = (await pool.query('SELECT record, runtime_manifest FROM function_revisions WHERE function_id=$1 ORDER BY revision_id', [fn])).rows;
  const directory = await mkdtemp(join(tmpdir(), 'flow-source-'));
  try {
    const keys = generateKeyPairSync('ed25519');
    await writeFile(join(directory, 'public.pem'), keys.publicKey.export({ type: 'spki', format: 'pem' }));
    const nativeEnv = { ...env, NATIVE_WORKER_URL: 'http://worker/execute', NATIVE_DISPATCHER_TOKEN_URL: dispatcher.tokenUrl,
      NATIVE_DISPATCHER_CLIENT_ID: dispatcher.clientId, NATIVE_DISPATCHER_SECRET_FILE: dispatcher.clientSecretFile,
      NATIVE_WORKER_AUDIENCE: dispatcher.audience, NATIVE_ADMISSION_AUDIENCE: 'urn:admission', NATIVE_OCI_SHIM_AUDIENCE: 'urn:oci-shim',
      NATIVE_IMAGE_INTAKE_AUDIENCE: 'urn:image-intake', NATIVE_IMAGE_ASSEMBLER_AUDIENCE: 'urn:image-assembler',
      NATIVE_EXECUTION_KEY_ID: 'test-key', NATIVE_EXECUTION_KEY_PATH: '/unused/test-key', NATIVE_EXECUTION_POOL_PROFILE: 'test-pool',
      NATIVE_EXECUTION_MAX_LIFETIME_SECONDS: '60', FLOW_FUNCTIONS_ISSUER: 'issuer', FLOW_FUNCTIONS_AUDIENCE: 'audience',
      FLOW_FUNCTIONS_CALLER: 'worker', FLOW_FUNCTIONS_KEY_ID: 'kid', FLOW_FUNCTIONS_PUBLIC_KEY_FILE: join(directory, 'public.pem') };
    const activations = [];
    const store = { ...fakeStore(pool), insertFnActivation: async (_p, activation) => { activations.push(activation); } };
    const signingKey = generateKeyPairSync('ed25519').privateKey;
    let at = Date.now();
    const unavailable = engine === 'unavailable';
    const shared = { env: nativeEnv, store, nativeExecutionKeySource: { getSigningKey: async () => ({ kid: 'test-key', key: signingKey }) },
      ...(unavailable ? { nativeDispatcherOptions: { now: () => at, sleep: async ms => { at += ms; } } } : {}) };
    await withWorker(async requests => {
      const api = await FN_HANDLERS.fnInvoke(context(pool, { ...shared, params: { actionId: fn }, body: { parameters: { name: 'api' } } }));
      if (unavailable) assert.deepEqual([api.statusCode, api.body.code, api.body.retryable], [503, 'NATIVE_WORKER_ENGINE_UNAVAILABLE', true]);
      else assert.deepEqual([api.statusCode, api.body.status], [202, 'completed'], JSON.stringify(api.body));

      const rawBody = Buffer.from(JSON.stringify({ operationId: 'op', attemptId: 'attempt', actionId: fn, params: { name: 'flow' } }));
      const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
      const iat = Math.floor(Date.now() / 1000);
      const unsigned = `${encode({ alg: 'EdDSA', typ: 'JWT', kid: 'kid' })}.${encode({ iss: 'issuer', aud: 'audience', sub: 'worker',
        tenantId: TENANT, workspaceId: 'w1', runId: 'run-a', iat, nbf: iat, exp: iat + 60, jti: 'jti',
        bodySha256: createHash('sha256').update(rawBody).digest('hex') })}`;
      // The flow-run tables belong to the executor; only that lookup is answered here.
      const flowPool = { connect: pool.connect.bind(pool), query: async (sql, args) => sql.includes('public.flow_execution_credentials')
        ? { rows: sql.includes('flow_native_runs') ? [{ flow_id: 'flow-a' }] : [] } : pool.query(sql, args) };
      const flow = await fnFlowInvoke(context(flowPool, { ...shared, identity: null, params: { runId: 'run-a' }, rawBody,
        req: { headers: { authorization: `Bearer ${unsigned}.${sign(null, Buffer.from(unsigned), keys.privateKey).toString('base64url')}` } } }));
      if (unavailable) assert.deepEqual([flow.statusCode, flow.body.code, flow.body.retryable], [503, 'GW_ADMISSION_UNAVAILABLE', true]);
      else assert.deepEqual([flow.statusCode, flow.body.status], [200, 'success'], JSON.stringify(flow.body));

      const accepted = requests.filter(request => !engine || request.projection.engine_version === engine);
      assert.deepEqual(accepted.map(request => request.params.name), unavailable ? [] : ['api', 'flow']);
      for (const name of ['api', 'flow']) {
        const attempts = requests.filter(request => request.params.name === name);
        assert.equal(new Set(attempts.map(request => request.activation_id)).size, 1);
        assert.equal(new Set(attempts.map(request => request.attempt_id)).size, 1);
        assert.equal(new Set(attempts.map(request => request.deadline)).size, 1);
      }
      for (const { projection } of requests) {
        assert.deepEqual(projection.language_profile, { name: language.matrixProfile, version: language.profile.toolchainVersion });
        if (language.catalogVersion) assert.equal(projection.base.version, language.catalogVersion);
        assert.equal(projection.budgets.max_host_calls, language.componentPolicy.maxHostCalls);
        assert.equal(projection.budgets.fuel, Math.ceil(projection.budgets.timeout_ms / 1000) * 2_000_000_000);
        assert.equal(projection.imports.includes('wasi:random/random@0.2.0'), language.builderLanguage !== 'java');
      }
      assert.deepEqual(activations.map(activation => activation.backend), ['native', 'native']);
    }, engine);
    assert.deepEqual((await pool.query('SELECT record, runtime_manifest FROM function_revisions WHERE function_id=$1 ORDER BY revision_id', [fn])).rows, storedBefore);
  } finally { await rm(directory, { recursive: true, force: true }); }
}

postgres('engine negotiation exhaustion is a retryable direct refusal and a not-sent flow step', async pool => {
  const kube = fakeKube();
  const upload = await uploadServer(pool);
  try {
    const language = languageForBuild('go');
    const build = await queuedBuild(pool, kube, upload, language, language.starterExample, 'engine-unavailable');
    assert.equal((await build.answer(build.output())).status, 200);
    await callBoth(pool, build.resourceId, language, 'unavailable');
  } finally { await upload.close(); }
});

for (const name of ['go', 'java', 'dotnet']) {
  const language = languageForBuild(name);
  const sourceBody = actionName => ({ workspaceId: 'w1', actionName, source: { inlineCode: language.starterExample }, execution: { runtime: language.runtimeIds[0] } });
  postgres(`${name} deploys and updates natively, keeps serving after a failed or refused build, and is called by the API and a flow`, async pool => {
    const kube = fakeKube();
    const upload = await uploadServer(pool);
    try {
      const body = sourceBody(`native-${name}`);
      const created = await FN_HANDLERS.fnDeploy(context(pool, { params: {}, body }));
      assert.equal(created.statusCode, 202, JSON.stringify(created.body));
      const fn = created.body.resourceId;
      assert.equal((await fakeStore(pool).getFnAction(pool, fn, TENANT)).entrypoint, language.entryPoint);
      const runner = newRunner(pool, kube);
      const seen = new Set();
      const nextJob = async () => {
        await runner.tick();
        const name = kube.jobs().map(job => job.metadata.name).find(value => !seen.has(value));
        seen.add(name);
        return name;
      };
      const first = await nextJob();
      const map = kube.objects.get(`configmaps/fn-builds/${first}`).data;
      assert.equal(map[language.sourceFile], language.starterExample);
      assert.equal(map['source.py'], undefined);
      const request = JSON.parse(map['request.json']);
      assert.deepEqual([request.language, request.entrypoint, 'environment' in request], [name, language.entryPoint, false]);
      const published = await runBuilder(kube, upload, first);
      assert.equal(published.status, 200, JSON.stringify(published.body));
      const scope = { tenant_id: TENANT, workspace_id: 'w1', function_id: fn };
      const active = async () => (await createActiveRevisionBinding(pool).read(scope)).revision_id;
      const initial = await active();
      assert.ok(initial.startsWith(`${name}-`));
      const workerIdentity = { sub: 'worker', isServiceAccount: true, tenantId: TENANT, workspaceId: 'w1' };
      const artifacts = { env, clock, objects: upload.objects };
      const available = await listPythonComponents(pool, workerIdentity, artifacts);
      assert.equal(available.components.length, 1);
      assert.deepEqual(await fetchPythonComponent(pool, workerIdentity, scope, available.components[0].digest, artifacts), componentFor(1));

      body.source.inlineCode += '// updated\n';
      assert.equal((await FN_HANDLERS.fnDeploy(context(pool, { params: { actionId: fn }, body }))).statusCode, 202);
      assert.equal((await runBuilder(kube, upload, await nextJob(), 'ok', 2)).status, 200);
      const updated = await active();
      assert.notEqual(updated, initial);

      for (const failure of [
        { code: 'SYNTAX_ERROR', message: `Invalid ${name} source or type`, line: 3 },
        { code: 'IMPORT_NOT_AVAILABLE', message: `Library not available in ${name}`, line: 3 },
        { code: 'WASM-UNSUPPORTED-API', message: `Network is not supported in ${name}`, line: 3 },
      ]) {
        body.source.inlineCode = name === 'java' ? 'import missing.Library;\npublic class Function {}\n'
          : name === 'dotnet' ? 'using Missing.Library;\npublic static class Function {}\n' : 'package main\n\nimport "net/http"\n';
        const deployed = await FN_HANDLERS.fnDeploy(context(pool, { params: { actionId: fn }, body }));
        const job = await nextJob();
        const token = kube.objects.get(`secrets/fn-builds/${job}`).stringData.token;
        const answer = await postResult(`${upload.url}/v1/internal/function-builds/${deployed.body.buildId}/result`, token,
          { result: { version: 1, status: 'failed', ...failure } });
        assert.equal(answer.status, 200);
        kube.end(job, 'Complete');
        const build = (await getBuilds(pool, fn, deployed.body.buildId)).body;
        assert.deepEqual([build.status, build.code, build.message, build.line], ['failed', failure.code, failure.message, failure.line]);
        assert.equal(await active(), updated);
      }
      await callBoth(pool, fn, language);
    } finally { await upload.close(); }
  });

  postgres(`${name} enforces tester, entry point, settings and limits gates and switch-off retains Knative`, async pool => {
    const deploy = (execution = {}, overrides = {}) => {
      const body = sourceBody(`${name}-gates`);
      Object.assign(body.execution, execution);
      return FN_HANDLERS.fnDeploy(context(pool, { params: {}, body, ...overrides }));
    };
    const denied = await deploy({}, { identity: identity({ username: 'other' }) });
    assert.deepEqual([denied.statusCode, denied.body.code], [403, 'SOURCE_BUILD_NOT_ALLOWED']);
    const settings = await deploy({ environment: { '1invalid': 'value' } });
    assert.deepEqual([settings.statusCode, settings.body.code], [400, 'SETTING_NOT_ALLOWED']);
    const entry = await deploy({ entrypoint: 'other' });
    assert.deepEqual([entry.statusCode, entry.body.message], [400, `The entry point of this language is ${language.entryPoint}.`]);
    assert.equal((await deploy({ limits: { timeoutMs: 60001 } })).statusCode, 400);
    assert.equal((await deploy({ limits: { memoryMb: 513 } })).statusCode, 400);
    assert.equal(await count(pool), 0);
    assert.equal(await count(pool, 'fn_actions'), 0);
    let knativeCalls = 0;
    const off = await deploy({}, { env: { ...env, FUNCTIONS_SOURCE_BUILD: 'off' }, deployKnativeService() { knativeCalls++; } });
    assert.equal(off.statusCode, 202);
    assert.equal('buildId' in off.body, false);
    assert.equal(knativeCalls, 1);
    assert.equal(await count(pool), 0);
  });

}

const presentSettingsRefusals = {
  javascript: 'Plain settings are not supported for JavaScript',
  typescript: 'Plain settings are not supported for JavaScript',
  go: 'Plain settings are not supported for Go',
  java: 'Plain settings are not supported for Java',
  dotnet: 'Plain settings are not supported for .NET',
};

for (const refusal of ['legacy message', 'present message', 'specific code']) for (const language of FUNCTION_LANGUAGES.filter(language => refusal !== 'present message' || presentSettingsRefusals[language.builderLanguage])) postgres(`${language.builderLanguage} rebuilds settings and preserves a legacy running version on old-builder refusal by ${refusal}`, async pool => {
  const kube = fakeKube();
  const upload = await uploadServer(pool);
  try {
    const body = { workspaceId: 'w1', actionName: 'plain-settings', source: { inlineCode: language.builderLanguage === 'python' ? source : language.starterExample },
      execution: { runtime: language.runtimeIds[0], entrypoint: language.builderLanguage === 'python' ? 'handle' : language.entryPoint } };
    const created = await FN_HANDLERS.fnDeploy(context(pool, { params: {}, body }));
    assert.equal(created.statusCode, 202, JSON.stringify(created.body));
    const fn = created.body.resourceId;
    const runner = newRunner(pool, kube);
    const jobFor = async buildId => {
      await runner.tick();
      return `fnbuild-${buildId.slice(4)}`;
    };
    const initialJob = await jobFor(created.body.buildId);
    assert.equal(JSON.parse(kube.objects.get(`configmaps/fn-builds/${initialJob}`).data['request.json']).environment, undefined);
    assert.equal((await runBuilder(kube, upload, initialJob)).status, 200);
    const scope = { tenant_id: TENANT, workspace_id: 'w1', function_id: fn };
    const active = async () => (await createActiveRevisionBinding(pool).read(scope)).revision_id;
    const original = await active();
    body.execution.environment = { color: 'blue', _Count: '2' };
    const changed = await FN_HANDLERS.fnDeploy(context(pool, { params: { actionId: fn }, body }));
    assert.equal(changed.statusCode, 202, JSON.stringify(changed.body));
    assert.equal(await active(), original);
    const changedJob = await jobFor(changed.body.buildId);
    assert.deepEqual(JSON.parse(kube.objects.get(`configmaps/fn-builds/${changedJob}`).data['request.json']).environment, body.execution.environment);
    const token = kube.objects.get(`secrets/fn-builds/${changedJob}`).stringData.token;
    assert.equal((await postResult(`${upload.url}/v1/internal/function-builds/${changed.body.buildId}/result`, token,
      { result: { status: 'failed', code: refusal === 'specific code' ? 'SETTINGS_NOT_SUPPORTED' : refusal === 'present message' ? 'SETTING_NOT_ALLOWED' : 'INVALID_REQUEST', message: refusal === 'specific code' ? 'Unsupported language settings' : refusal === 'present message' ? presentSettingsRefusals[language.builderLanguage] : 'Environment settings are only supported for Python by this builder' } })).status, 200);
    kube.end(changedJob, 'Complete');
    const failed = (await getBuilds(pool, fn, changed.body.buildId)).body;
    assert.equal(failed.code, 'SETTINGS_NOT_SUPPORTED');
    assert.equal(failed.message, `This installation's builder does not support plain settings for ${language.builderLanguage}.`);
    assert.equal(await active(), original);
    const retried = await FN_HANDLERS.fnDeploy(context(pool, { params: { actionId: fn }, body }));
    assert.equal((await runBuilder(kube, upload, await jobFor(retried.body.buildId), 'ok', 2)).status, 200);
    assert.notEqual(await active(), original);
  } finally { await upload.close(); }
});

for (const environment of [{}, { COLOR: 'blue' }]) {
  for (const failure of [
    { code: 'COMPILE_ERROR', message: "Function.cs(3,9): error CA1416: 'Environment.Exit(int)' is unsupported on: 'wasi'", line: 3 },
    { code: 'SETTING_NOT_ALLOWED', message: 'Setting name is refused', line: 1 },
    { code: 'SETTING_NOT_ALLOWED', message: 'Invalid plain settings', line: 1 },
    ...(Object.keys(environment).length ? [] : [{ code: 'SETTINGS_NOT_SUPPORTED', message: 'Environment settings are only supported for Python by this builder', line: 2 }]),
  ]) postgres(`builder preserves ${failure.code} with ${Object.keys(environment).length} settings`, async pool => {
    const kube = fakeKube();
    const upload = await uploadServer(pool);
    try {
      const language = FUNCTION_LANGUAGES.find(language => language.builderLanguage === 'dotnet');
      const body = { workspaceId: 'w1', actionName: 'compile-error', source: { inlineCode: language.starterExample }, execution: { runtime: language.runtimeIds[0], entrypoint: language.entryPoint, environment } };
      const created = await FN_HANDLERS.fnDeploy(context(pool, { params: {}, body }));
      assert.equal(created.statusCode, 202);
      await newRunner(pool, kube).tick();
      const job = `fnbuild-${created.body.buildId.slice(4)}`;
      const token = kube.objects.get(`secrets/fn-builds/${job}`).stringData.token;
      assert.equal((await postResult(`${upload.url}/v1/internal/function-builds/${created.body.buildId}/result`, token, { result: { status: 'failed', ...failure } })).status, 200);
      const failed = (await getBuilds(pool, created.body.resourceId, created.body.buildId)).body;
      assert.equal(failed.code, failure.code);
      assert.equal(failed.message, failure.message);
      assert.equal(failed.line, failure.line);
    } finally { await upload.close(); }
  });
}

for (const language of FUNCTION_LANGUAGES) {
  postgres(`${language.builderLanguage} uploads revision 18 and 19 components with every supported helper combination`, async pool => {
    const kube = fakeKube();
    const upload = await uploadServer(pool);
    const runner = newRunner(pool, kube);
    const seen = new Set();
    try {
      let sequence = 0;
      for (const allowance of [language.previousAllowance, language.allowance]) {
        for (const [http, secrets] of [[false, false], [true, false], [false, true], [true, true]]) {
          if ((http && !allowance.httpHelperImports) || (secrets && !allowance.secretsHelperImports)) continue;
          const body = { workspaceId: 'w1', actionName: `clock-${language.builderLanguage}-${++sequence}`,
            source: { inlineCode: language.builderLanguage === 'python' ? source : language.starterExample },
            execution: { runtime: language.runtimeIds[0], entrypoint: language.builderLanguage === 'python' ? 'handle' : language.entryPoint } };
          const created = await FN_HANDLERS.fnDeploy(context(pool, { params: {}, body }));
          assert.equal(created.statusCode, 202, JSON.stringify(created.body));
          await runner.tick();
          const name = kube.jobs().map(job => job.metadata.name).find(name => !seen.has(name));
          seen.add(name);
          const output = builderOutput(kube, name);
          output.result.manifest.engineVersion = output.result.build.wasmtimeVersion = allowance === language.previousAllowance ? '49.0.5' : '48.0.12';
          if (language.builderLanguage === 'python') output.result.build.compilerImage = allowance.compiler.image;
          else output.result.build.compiler = structuredClone(allowance.compiler);
          output.result.manifest.imports = http || secrets ? [...allowance.sourceImports,
            ...(http ? allowance.httpHelperImports : []), ...(secrets ? allowance.secretsHelperImports : [])] : [...allowance.imports];
          const token = kube.objects.get(`secrets/fn-builds/${name}`).stringData.token;
          const answer = await postResult(`${upload.url}/v1/internal/function-builds/${created.body.buildId}/result`, token, output);
          assert.equal(answer.status, 200, JSON.stringify(answer.body));
          kube.end(name, 'Complete');
          const { rows } = await pool.query('SELECT runtime_manifest FROM function_revisions WHERE function_id=$1', [created.body.resourceId]);
          const evidence = JSON.parse((await upload.objects.get(rows[0].runtime_manifest.provenance.ref.slice('artifact://'.length))).toString());
          assert.equal(evidence.allowance.sourceCommit, allowance === language.previousAllowance ? '7714a6b4165906851058119b96972d2eea117f0c' : '1c2bfb121f88f546e100cd5a5bfe654d1e0dc7ff');
          assert.equal(rows[0].runtime_manifest.budgets.maxHostCalls, 1024 + (http ? 20 : 0) + (secrets ? 16 : 0));
          assert.ok(rows[0].runtime_manifest.grants.every(grant => grant.interface !== 'falcone:host/clock@0.2.0'));
        }
      }
    } finally { await upload.close(); }
  });
}

for (const language of FUNCTION_LANGUAGES) postgres(`${language.builderLanguage} refuses mismatched builder and manifest engines`, async pool => {
  const kube = fakeKube();
  const upload = await uploadServer(pool);
  try {
    for (const [buildEngine, manifestEngine] of [['49.0.5', '48.0.12'], ['48.0.12', '49.0.5']]) {
      const python = language.builderLanguage === 'python';
      const build = await queuedBuild(pool, kube, upload, python ? { ...language, entryPoint: 'handle' } : language,
        python ? source : language.starterExample, `mixed-${buildEngine}`);
      const output = build.output();
      output.result.build.wasmtimeVersion = buildEngine;
      output.result.manifest.engineVersion = manifestEngine;
      const answer = await build.answer(output);
      assert.deepEqual([answer.status, answer.body.code], [422, 'TOOLCHAIN_MISMATCH']);
      assert.equal(await manifestOf(pool, build.resourceId), undefined);
    }
  } finally { await upload.close(); }
});

// ---- Go, Java and .NET capabilities ------------------------------------------------------------------
const HELPER_SOURCES = {
  go: 'package main\n\nimport "falcone.local/go-profile/bindings"\n\nfunc Main(params map[string]any) (any, error) {\n\treturn falcone.Secret("db-password")\n}\n',
  java: 'public class Function {\n    public static Object main(java.util.Map<String, Object> params) {\n        return Falcone.secret("db-password");\n    }\n}\n',
  dotnet: 'using System.Text.Json.Nodes;\npublic static class Function {\n    public static JsonNode? Main(JsonObject p) => Falcone.Secret("db-password");\n}\n',
};
// The HTTP example the console offers for a language, exactly as it is copied.
const consoleHttpExample = language => runInNewContext(readFileSync(
  new URL('../../../web-console-next/src/pages/consoleFunctions/InternetSection.tsx', import.meta.url), 'utf8')
  .match(new RegExp(`^  ${language}: ('(?:[^'\\\\]|\\\\.)*'),$`, 'm'))[1]);
const HELPER_FORMS = [[false, false], [true, false], [false, true], [true, true]];
const helperImportList = (allowance, http, secrets) => [...allowance.sourceImports,
  ...(http ? allowance.httpHelperImports : []), ...(secrets ? allowance.secretsHelperImports : [])];

// Queue one source build and hand back what posts the builder's answer for it.
async function queuedBuild(pool, kube, upload, language, code, actionName, actionId) {
  const body = { workspaceId: 'w1', actionName, source: { inlineCode: code }, execution: { runtime: language.runtimeIds[0], entrypoint: language.entryPoint } };
  const deployed = await FN_HANDLERS.fnDeploy(context(pool, { params: actionId ? { actionId } : {}, body }));
  assert.equal(deployed.statusCode, 202, JSON.stringify(deployed.body));
  await newRunner(pool, kube).tick();
  const name = `fnbuild-${deployed.body.buildId.slice(4)}`;
  const token = kube.objects.get(`secrets/fn-builds/${name}`).stringData.token;
  const answer = async output => {
    const result = await postResult(`${upload.url}/v1/internal/function-builds/${deployed.body.buildId}/result`, token, output);
    kube.end(name, 'Complete');
    return result;
  };
  return { ...deployed.body, name, answer, output: () => builderOutput(kube, name) };
}
const manifestOf = async (pool, functionId) => (await pool.query('SELECT runtime_manifest FROM function_revisions WHERE function_id=$1', [functionId])).rows[0]?.runtime_manifest;

for (const name of ['go', 'java', 'dotnet']) {
  const language = languageForBuild(name);
  const fuelOf = helpers => name === 'java' ? (helpers ? 440000000 : 220000000) : language.componentPolicy.fuel ?? 100000000;

  postgres(`${name} uploads every helper form of the new builder with its budgets`, async pool => {
    const kube = fakeKube();
    const upload = await uploadServer(pool);
    try {
      for (const [http, secrets] of HELPER_FORMS) {
        const build = await queuedBuild(pool, kube, upload, language, HELPER_SOURCES[name], `${name}-${http}-${secrets}`);
        const output = build.output();
        // A plain Java component lists the whole record; a plain Go or .NET one lists what it uses.
        output.result.manifest.imports = http || secrets || name !== 'java'
          ? helperImportList(language.allowance, http, secrets) : [...language.allowance.imports];
        const answer = await build.answer(output);
        assert.equal(answer.status, 200, JSON.stringify(answer.body));
        const { budgets } = await manifestOf(pool, build.resourceId);
        assert.deepEqual([budgets.fuel, budgets.maxHostCalls], [fuelOf(http || secrets), 1024 + (http ? 20 : 0) + (secrets ? 16 : 0)]);
      }
    } finally { await upload.close(); }
  });

  postgres(`${name} refuses one import too many and a mixed builder engine pair`, async pool => {
    const kube = fakeKube();
    const upload = await uploadServer(pool);
    try {
      let sequence = 0;
      const refused = async (compiler, imports, mixed = false) => {
        const build = await queuedBuild(pool, kube, upload, language, HELPER_SOURCES[name], `${name}-refused-${++sequence}`);
        const output = build.output();
        output.result.build.compiler = structuredClone(compiler);
        output.result.manifest.imports = imports;
        if (mixed) output.result.build.wasmtimeVersion = '49.0.5';
        const answer = await build.answer(output);
        assert.deepEqual([answer.status, answer.body.code], [422, mixed ? 'TOOLCHAIN_MISMATCH' : 'UNSUPPORTED_IMPORTS'], JSON.stringify(imports));
        assert.equal(await manifestOf(pool, build.resourceId), undefined);
      };
      for (const [http, secrets] of HELPER_FORMS.slice(1)) {
        await refused(language.allowance.compiler, [...helperImportList(language.allowance, http, secrets), 'falcone:host/storage@0.2.0']);
        await refused(language.previousAllowance.compiler, helperImportList(language.allowance, http, secrets), true);
      }
      await refused(language.previousAllowance.compiler, ['falcone:host/logging@0.2.0', 'falcone:host/http@0.2.0']);
    } finally { await upload.close(); }
  });

  postgres(`${name} ends a helper build of the present builder with one sentence and keeps the running version`, async pool => {
    const kube = fakeKube();
    const upload = await uploadServer(pool);
    try {
      const first = await queuedBuild(pool, kube, upload, language, language.starterExample, `${name}-early`);
      assert.equal((await first.answer(first.output())).status, 200);
      const scope = { tenant_id: TENANT, workspace_id: 'w1', function_id: first.resourceId };
      const running = (await createActiveRevisionBinding(pool).read(scope)).revision_id;
      // The refusals builder 7aa3cc0 gives for the first line that names a helper.
      const lineOf = (code, text) => code.split('\n').findIndex(line => line.includes(text)) + 1;
      const secret = HELPER_SOURCES[name];
      const javaStored = ['SYNTAX_ERROR', "The build failed on a line that uses Falcone: check its types, or this installation's builder cannot yet build Java Functions that use Internet access or secrets."];
      const cases = {
        go: () => [[secret, { code: 'WASM-PACKAGE-NOT-IN-CATALOGUE', message: 'uncatalogued module is not supported in a Function', line: lineOf(secret, 'bindings') },
          ['HELPERS_NOT_SUPPORTED', "This installation's builder cannot yet build Go Functions that use Internet access or secrets."]]],
        java: () => {
          // The HTTP example declares a Falcone.Response, which javac reports as a missing package.
          const example = consoleHttpExample('java');
          return [[secret, { code: 'SYNTAX_ERROR', message: 'Invalid Java source or type', line: lineOf(secret, 'Falcone.') }, javaStored],
            [example, { code: 'IMPORT_NOT_AVAILABLE', message: 'Not available: An imported package', line: lineOf(example, 'Falcone.Response') }, javaStored]];
        },
        dotnet: () => [[secret, { code: 'WASM-UNSUPPORTED-API', message: 'Reserved wrapper identifier is not supported in a Function', line: lineOf(secret, 'Falcone.') },
          ['HELPERS_NOT_SUPPORTED', "This installation's builder cannot yet build .NET Functions that use Internet access or secrets."]]],
      }[name]();
      for (const [code, present, stored] of cases) {
        for (const [line, expected] of [[present.line, stored], [1, [present.code, present.message]]]) {
          const build = await queuedBuild(pool, kube, upload, language, code, `${name}-early`, first.resourceId);
          assert.equal((await build.answer({ result: { version: 1, status: 'failed', ...present, line } })).status, 200);
          const failed = (await getBuilds(pool, first.resourceId, build.buildId)).body;
          assert.deepEqual([failed.status, failed.code, failed.message, failed.line], ['failed', ...expected, line]);
          assert.equal((await createActiveRevisionBinding(pool).read(scope)).revision_id, running);
        }
      }
    } finally { await upload.close(); }
  });
}

postgres('a plain Java upload that declares the helper fuel is refused', async pool => {
  const kube = fakeKube();
  const upload = await uploadServer(pool);
  try {
    const language = languageForBuild('java');
    const build = await queuedBuild(pool, kube, upload, language, language.starterExample, 'java-greedy');
    const output = build.output();
    output.result.manifest.budgets.fuel = 440000000;
    const answer = await build.answer(output);
    assert.deepEqual([answer.status, answer.body.code], [422, 'FUEL_BUDGET_EXCEEDED']);
    assert.equal(await manifestOf(pool, build.resourceId), undefined);
  } finally { await upload.close(); }
});

for (const language of FUNCTION_LANGUAGES) postgres(`${language.builderLanguage} accepts a plain upload of the present builder`, async pool => {
  const kube = fakeKube();
  const upload = await uploadServer(pool);
  try {
    const python = language.builderLanguage === 'python';
    const build = await queuedBuild(pool, kube, upload, python ? { ...language, entryPoint: 'handle' } : language,
      python ? source : language.starterExample, 'present-plain');
    const output = build.output();
    const { compiler, imports } = language.previousAllowance;
    if (python) output.result.build.compilerImage = compiler.image;
    else output.result.build.compiler = structuredClone(compiler);
    output.result.manifest.imports = ['go', 'dotnet'].includes(language.builderLanguage)
      ? ['falcone:host/logging@0.2.0', 'falcone:host/cancellation@0.2.0', 'falcone:host/clock@0.2.0', 'wasi:random/random@0.2.0'] : [...imports];
    const answer = await build.answer(output);
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
  } finally { await upload.close(); }
});

postgres('a version built with revision 15 is still called and rolled back to', async pool => {
  const language = languageForBuild('go');
  const kube = fakeKube();
  const upload = await uploadServer(pool);
  try {
    // Revision 15 knew neither the clock nor this record. It is put in place of the previous record only
    // while the old version is published.
    const retired = { compiler: { ...structuredClone(language.previousAllowance.compiler), digest: `sha256:${'1'.repeat(64)}` },
      imports: language.previousAllowance.imports.filter(name => name !== 'falcone:host/clock@0.2.0') };
    const kept = { compiler: language.previousAllowance.compiler, imports: language.previousAllowance.imports };
    const publishRetired = async (actionName, actionId, code) => {
      const build = await queuedBuild(pool, kube, upload, language, code, actionName, actionId);
      const output = build.output();
      output.result.build.compiler = structuredClone(retired.compiler);
      output.result.build.wasmtimeVersion = output.result.manifest.engineVersion = '49.0.5';
      return { ...build, reply: await build.answer(output) };
    };
    let first;
    Object.assign(language.previousAllowance, retired);
    try { first = await publishRetired('retired', undefined, language.starterExample); }
    finally { Object.assign(language.previousAllowance, kept); }
    assert.equal(first.reply.status, 200, JSON.stringify(first.reply.body));
    const fn = first.resourceId;
    const scope = { tenant_id: TENANT, workspace_id: 'w1', function_id: fn };
    const read = async () => (await createActiveRevisionBinding(pool).read(scope)).revision_id;
    const old = await read();
    await callBoth(pool, fn, language, '48.0.12');

    // The pair is no longer accepted for an upload.
    const again = await publishRetired('retired-again', undefined, language.starterExample);
    assert.deepEqual([again.reply.status, again.reply.body.code], [422, 'COMPILER_DIGEST_MISMATCH']);

    const second = await queuedBuild(pool, kube, upload, language, `${language.starterExample}// second\n`, 'retired', fn);
    const output = second.output();
    output.component = componentFor(2);
    Object.assign(output.result.manifest, { artifactDigest: `sha256:${createHash('sha256').update(componentFor(2)).digest('hex')}` });
    assert.equal((await second.answer(output)).status, 200);
    assert.notEqual(await read(), old);
    await callBoth(pool, fn, language, '49.0.5');

    const current = await fakeStore(pool).getFnAction(pool, fn, TENANT);
    const target = { ...current, version_id: 'fnv_old', version_number: 1, status: 'retained', source_code: language.starterExample, plain_settings: {} };
    const store = { ...fakeStore(pool),
      listFnActionVersions: async () => [{ ...current, version_number: 2, status: 'active' }, target],
      activateFnActionVersion: async (db, _action, version) => {
        await db.query('UPDATE fn_actions SET source_code=$1 WHERE resource_id=$2', [version.source_code, fn]);
        return version;
      },
    };
    const rollback = await FN_HANDLERS.fnRollback(context(pool, { store, params: { actionId: fn }, body: { versionId: target.version_id } }));
    assert.equal(rollback.statusCode, 202, JSON.stringify(rollback.body));
    await newRunner(pool, kube).tick();
    const job = `fnbuild-${rollback.body.buildId.slice(4)}`;
    const answer = await postResult(`${upload.url}/v1/internal/function-builds/${rollback.body.buildId}/result`,
      kube.objects.get(`secrets/fn-builds/${job}`).stringData.token, builderOutput(kube, job));
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    await callBoth(pool, fn, language, '48.0.12');
    // The retained revision itself stays readable.
    assert.ok(await createRevisionRuntimeReader(pool)(scope, old));
  } finally { await upload.close(); }
});

test('the secret hint follows each language and its case', () => {
  const cases = {
    go: { yes: ['v, err := falcone.Secret("a")', 'import f "falcone.local/go-profile/bindings"\nv, err := f.Secret("a")'],
      no: ['falcone.secret("a")', 'Falcone.Secret("a")', '// falcone.Secret("a")', 's := "falcone.Secret(a)"', 's := `falcone.Secret(a)`'] },
    java: { yes: ['Falcone.secret("a")', 'import static Falcone.secret;\nString v = secret("a");', 'import static Falcone.*;\nString v = secret("a");'],
      no: ['falcone.secret("a")', 'Falcone.Secret("a")', '/* Falcone.secret("a") */', 'String s = "Falcone.secret(a)";'] },
    dotnet: { yes: ['Falcone.Secret("a")', 'using static Falcone;\nvar v = Secret("a");', 'var h = $"Bearer {Falcone.Secret("a")}";'],
      no: ['Falcone.secret("a")', 'falcone.Secret("a")', '// Falcone.Secret("a")', 'var s = "Falcone.Secret(a)";', 'var s = @"Falcone.Secret(a)";', 'var s = $"Falcone.Secret({1})";'] },
  };
  for (const [language, { yes, no }] of Object.entries(cases)) {
    for (const code of yes) assert.equal(usesSecretHelper(language, code), true, `${language}: ${code}`);
    for (const code of no) assert.equal(usesSecretHelper(language, code), false, `${language}: ${code}`);
  }
});

postgres('inventory and quick deploy list expose caller source build permission only when enabled', async pool => {
  const store = { ...fakeStore(pool), listFnActions: async () => [] };
  for (const handler of ['fnInventory', 'fnListActions']) {
    for (const [username, expected] of [['tess', true], ['mallory', false]]) {
      const result = await FN_HANDLERS[handler](context(pool, { params: { workspaceId: 'w1' }, store, identity: identity({ username }) }));
      assert.equal(result.statusCode, 200);
      assert.equal(result.body.canBuildFromSource, expected);
      assert.ok(result.body.sourceLanguages.some(language => language.runtimeIds.includes('python:3.12')));
    }
    const result = await FN_HANDLERS[handler](context(pool, { params: { workspaceId: 'w1' }, store, env: { ...env, FUNCTIONS_SOURCE_BUILD: 'off' } }));
    assert.equal(result.body.canBuildFromSource, undefined);
    assert.equal(result.body.sourceLanguages, undefined);
  }
});

postgres('wildcard and named policy agree with workspace authority across deploy, update, rollback and inventory', async pool => {
  const created = await post(pool, 'permission-target');
  const kube = fakeKube();
  const upload = await uploadServer(pool);
  try {
    await newRunner(pool, kube).tick();
    assert.equal((await runBuilder(kube, upload, kube.jobs()[0].metadata.name)).status, 200);
  } finally { await upload.close(); }
  const fn = created.body.resourceId;
  const current = await fakeStore(pool).getFnAction(pool, fn, TENANT);
  const target = { ...current, version_id: 'fnv_prior', version_number: 1, status: 'retained', plain_settings: {} };
  const store = { ...fakeStore(pool), listFnActions: async () => [],
    listFnActionVersions: async () => [{ ...current, version_number: 2, status: 'active' }, target],
    activateFnActionVersion: async () => target };
  const roles = [['workspace_owner'], ['workspace_admin'], ['workspace_developer'], ['workspace_viewer'], ['workspace_operator'], ['workspace_auditor'], ['tenant_admin'], ['service_account'], ['service_account', 'workspace_developer']];
  let sequence = 0;
  for (const policy of ['*', ' * ', 'tess', 'tess, tom', '', undefined]) {
    for (const role of roles) for (const place of ['own', 'sibling', 'foreign']) {
      const who = identity({ roles: role, ...(place === 'sibling' ? { workspaceId: 'w2', workspaceIds: ['w2'] } : place === 'foreign' ? { tenantId: 't2', workspaceId: 'w3', workspaceIds: ['w3'] } : {}) });
      const allowed = place === 'own' && role.some(r => ['workspace_owner', 'workspace_admin', 'workspace_developer'].includes(r)) && !!policy;
      const options = { env: { ...env, FUNCTIONS_SOURCE_BUILD_TESTERS: policy }, identity: who, store };
      for (const handler of ['fnInventory', 'fnListActions']) {
        const result = await FN_HANDLERS[handler](context(pool, { ...options, params: { workspaceId: 'w1' } }));
        if (result.statusCode === 200) assert.equal(result.body.canBuildFromSource, allowed, `${handler}: ${policy} ${role}`);
        else assert.equal(result.statusCode, 403);
      }
      for (const action of ['create', 'update', 'rollback']) {
        const before = await Promise.all(['function_builds', 'fn_actions', 'fn_action_versions', 'function_revisions'].map(table => count(pool, table)));
        const result = action === 'rollback'
          ? await FN_HANDLERS.fnRollback(context(pool, { ...options, params: { actionId: fn }, body: { versionId: target.version_id } }))
          : await FN_HANDLERS.fnDeploy(context(pool, { ...options, params: action === 'update' ? { actionId: fn } : {}, body: deployBody(action === 'create' ? `permission-${++sequence}` : 'permission-target') }));
        assert.ok(allowed ? result.statusCode === 202 : [403, 404].includes(result.statusCode), `${action}: ${policy} ${role} ${place}: ${JSON.stringify(result.body)}`);
        if (!allowed) assert.deepEqual(await Promise.all(['function_builds', 'fn_actions', 'fn_action_versions', 'function_revisions'].map(table => count(pool, table))), before);
      }
    }
  }
});

postgres('wildcard preserves max_functions admission and concurrent build limits across writers', async pool => {
  const wildcard = { ...env, FUNCTIONS_SOURCE_BUILD_TESTERS: '*' };
  const before = await count(pool);
  const denied = await post(pool, 'quota-denied', source, { env: wildcard,
    quotaOptions: { load: async () => ({ resolveEffectiveLimit: async () => ({ effectiveLimit: 0 }), evaluateQuotaDecision: () => ({ allowed: false }) }) },
    recordQuotaEnforcement: async () => {} });
  assert.deepEqual([denied.statusCode, denied.body.code], [402, 'QUOTA_EXCEEDED']);
  assert.equal(await count(pool), before);
  assert.equal(await count(pool, 'fn_actions'), 0);
  const kube = fakeKube();
  const created = [];
  for (const [name, workspaceId, username] of [['one', 'w1', 'anna'], ['two', 'w1', 'ben'], ['three', 'w2', 'anna'], ['four', 'w3', 'anna']]) {
    const result = await post(pool, name, source, { env: wildcard, workspaceId,
      identity: identity({ username, tenantId: workspaceId === 'w3' ? 't2' : TENANT, workspaceId, workspaceIds: [workspaceId], roles: ['workspace_developer'] }) });
    assert.equal(result.statusCode, 202);
    created.push(result.body.buildId);
  }
  await newRunner(pool, kube, { env: wildcard }).tick();
  const builds = (await pool.query('SELECT build_id, status FROM function_builds')).rows;
  assert.equal(builds.filter(build => build.status === 'building').length, 2);
  assert.equal(builds.find(build => build.build_id === created[1]).status, 'queued');
  assert.equal(builds.find(build => build.build_id === created[3]).status, 'queued');
});

postgres('wildcard writers publish uploaded build results only with their build token', async pool => {
  const wildcard = { ...env, FUNCTIONS_SOURCE_BUILD_TESTERS: '*' };
  const kube = fakeKube();
  const upload = await uploadServer(pool, { env: wildcard });
  try {
    for (const role of ['workspace_owner', 'workspace_admin', 'workspace_developer']) {
      const created = await post(pool, `upload-${role}`, source, { env: wildcard, identity: identity({ username: role, roles: [role] }) });
      assert.equal(created.statusCode, 202);
      await newRunner(pool, kube, { env: wildcard }).tick();
      const job = `fnbuild-${created.body.buildId.slice(4)}`;
      const before = await count(pool, 'function_revisions');
      const refused = await postResult(`${upload.url}/v1/internal/function-builds/${created.body.buildId}/result`, 'wrong-token', builderOutput(kube, job));
      assert.equal(refused.status, 401);
      assert.equal(await count(pool, 'function_revisions'), before);
      assert.equal((await runBuilder(kube, upload, job)).status, 200);
      assert.equal(await count(pool, 'function_revisions'), before + 1);
    }
  } finally { await upload.close(); }
});

postgres('wildcard opens no source builds when a switch is off or the scope is not non-production', async pool => {
  const wildcard = { ...env, FUNCTIONS_SOURCE_BUILD_TESTERS: '*' };
  let sequence = 0;
  for (const disabled of [
    { FUNCTIONS_SOURCE_BUILD: 'off' }, { FUNCTIONS_SOURCE_BUILD: undefined },
    { FUNCTIONS_NATIVE_ALPHA: 'false' }, { FUNCTIONS_NATIVE_ALPHA: undefined },
    { FUNCTIONS_INSTALLATION_SCOPE: 'production' }, { FUNCTIONS_INSTALLATION_SCOPE: undefined },
    { FUNCTIONS_INSTALLATION_SCOPE: 'unknown' },
  ]) {
    const options = { env: { ...wildcard, ...disabled }, deployKnativeService: async () => {} };
    const result = await post(pool, `disabled-${++sequence}`, source, options);
    assert.equal(result.statusCode, 202, JSON.stringify(result.body));
    assert.equal(result.body.buildId, undefined);
    const inventory = await FN_HANDLERS.fnInventory(context(pool, { ...options, params: { workspaceId: 'w1' }, store: { ...fakeStore(pool), listFnActions: async () => [] } }));
    assert.equal(inventory.body.canBuildFromSource, undefined);
  }
  assert.equal(await count(pool), 0);
});

for (const date of ['2027-02-01T00:00:00Z', '2030-01-01T00:00:00Z']) {
  for (const language of FUNCTION_LANGUAGES) postgres(`${language.builderLanguage} builds, uploads, lists and fetches without an end date on ${date}`, async pool => {
    const alphaClock = () => new Date(date);
    const kube = fakeKube();
    const upload = await uploadServer(pool, { pythonAlphaClock: alphaClock });
    try {
      const created = await FN_HANDLERS.fnDeploy(context(pool, { params: {}, pythonAlphaClock: alphaClock,
        body: { workspaceId: 'w1', actionName: `no-end-${language.builderLanguage}`,
          source: { inlineCode: language.builderLanguage === 'python' ? source : language.starterExample },
          execution: { runtime: language.runtimeIds[0], entrypoint: language.builderLanguage === 'python' ? 'handle' : language.entryPoint } } }));
      assert.equal(created.statusCode, 202, JSON.stringify(created.body));
      await newRunner(pool, kube).tick();
      const published = await runBuilder(kube, upload, kube.jobs()[0].metadata.name);
      assert.equal(published.status, 200, JSON.stringify(published.body));
      const worker = { sub: 'worker', isServiceAccount: true, tenantId: TENANT, workspaceId: 'w1' };
      const options = { env, clock: alphaClock, objects: upload.objects };
      const available = await listPythonComponents(pool, worker, options);
      assert.equal(available.components.length, 1);
      assert.deepEqual(await fetchPythonComponent(pool, worker, { tenant_id: TENANT, workspace_id: 'w1',
        function_id: created.body.resourceId }, available.components[0].digest, options), componentFor(1));
    } finally { await upload.close(); }
  });
}
