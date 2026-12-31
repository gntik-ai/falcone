// Issue #2383: a native Function names the workspace secrets it may read. A real PostgreSQL, the
// OpenBao double, the real secret listener, and a worker that asks for the values while its attempt runs.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { format } from 'node:util';
import { createHash, createPublicKey, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import pg from 'pg';
import Ajv from 'ajv/dist/2020.js';
import { FN_HANDLERS } from '../../fn-handlers.mjs';
import { ensureSchema } from '../../tenant-store.mjs';
import { forwardMigration } from '../../governance-schema.mjs';
import { fnBuildUpload } from '../../function-builds/upload.mjs';
import { createBuildRunner } from '../../function-builds/runner.mjs';
import { languageForBuild } from '../../function-builds/languages.mjs';
import { createActiveRevisionBinding } from '../../functions-api/revisions/active-binding.mjs';
import { createRevisionRuntimeReader } from '../../revision-runtime-manifest.mjs';
import { fnFlowInvoke } from '../../flow-function-invoke.mjs';
import { createVaultKvClient, createWorkspaceSecretStore } from '../../vault-secrets.mjs';
import { createSecretGrantServer, startSecretGrantServer, SECRET_GRANT_DENIAL, SECRET_GRANT_PATH } from '../../function-secret-grant.mjs';
import { routes } from '../../routes.mjs';
import { fakeOpenBao } from '../../../../tests/helpers/fake-openbao-kv.mjs';
import { clock, env as baseEnv, fixture, memoryObjects, readSigningKey } from '../../../../tests/support/python-component.mjs';
import { workerResult, tokenResponse, identity as dispatcher } from '../../../../tests/support/native-dispatch-fixture.mjs';

const TENANT = 't1';
const MARKER = 'marker-Zk9qPvLm3-value';
const SOURCE = 'import falcone\n\ndef handle(params):\n    return {"length": len(falcone.secret("db-password"))}\n';
const IMAGE = `registry.example/falcone/builder@sha256:${'a'.repeat(64)}`;
const signingKeys = generateKeyPairSync('ed25519');
const keySource = { getSigningKey: async () => ({ kid: 'test-key', key: signingKeys.privateKey }) };
// The public key a Knative Service carries to verify its callers.
process.env.FN_INVOCATION_JWKS = JSON.stringify({ keys: [{ ...generateKeyPairSync('ed25519').publicKey.export({ format: 'jwk' }), kid: 'invocation' }] });
const env = { ...baseEnv, FUNCTION_EGRESS_ENABLED: 'true', PUBLIC_DOMAIN_ROOT: 'console.example.org', FUNCTIONS_NATIVE_ALPHA_ALLOWLIST: '', FUNCTIONS_SOURCE_BUILD: 'beta', FUNCTIONS_SOURCE_BUILD_TESTERS: 'tess',
  FUNCTIONS_BUILD_NAMESPACE: 'fn-builds', FUNCTIONS_BUILDER_IMAGE: IMAGE, FUNCTIONS_BUILD_UPLOAD_URL_BASE: 'http://127.0.0.1:1',
  NATIVE_WORKER_URL: 'http://worker/execute', NATIVE_DISPATCHER_TOKEN_URL: dispatcher.tokenUrl,
  NATIVE_DISPATCHER_CLIENT_ID: dispatcher.clientId, NATIVE_DISPATCHER_SECRET_FILE: dispatcher.clientSecretFile,
  NATIVE_WORKER_AUDIENCE: dispatcher.audience, NATIVE_ADMISSION_AUDIENCE: 'urn:admission', NATIVE_OCI_SHIM_AUDIENCE: 'urn:oci-shim',
  NATIVE_IMAGE_INTAKE_AUDIENCE: 'urn:image-intake', NATIVE_IMAGE_ASSEMBLER_AUDIENCE: 'urn:image-assembler',
  NATIVE_EXECUTION_KEY_ID: 'test-key', NATIVE_EXECUTION_KEY_PATH: '/unused/test-key', NATIVE_EXECUTION_POOL_PROFILE: 'test-pool',
  NATIVE_EXECUTION_MAX_LIFETIME_SECONDS: '60' };
const identity = (overrides = {}) => ({ sub: 'u-tess', username: 'tess', actorType: 'tenant_owner', tenantId: TENANT, workspaceId: 'w1', workspaceIds: ['w1'], roles: ['tenant_owner', 'workspace_owner'], ...overrides });

// ---- everything the process writes, to search for the marker -----------------------------------------
const written = [];
for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
  const original = console[level];
  console[level] = (...args) => { written.push(format(...args)); original(...args); };
}
const realStderr = process.stderr.write.bind(process.stderr);
process.stderr.write = (chunk, ...rest) => { written.push(String(chunk)); return realStderr(chunk, ...rest); };

// ---- database ----------------------------------------------------------------------------------------
async function database(run) {
  const admin = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await admin.connect();
  const name = `function_secrets_${randomUUID().replaceAll('-', '')}`;
  const url = new URL(process.env.DATABASE_URL);
  url.pathname = `/${name}`;
  let pool;
  const closed = [];
  try {
    await admin.query(`CREATE DATABASE ${name}`);
    pool = new pg.Pool({ connectionString: url.href });
    pool.on('connect', client => closed.push(new Promise(resolve => client.once('end', resolve))));
    await ensureSchema(pool);
    for (const migration of ['126-revision-route-storage', '127-revision-runtime-manifest']) {
      await pool.query(forwardMigration(readFileSync(`packages/provisioning-orchestrator/src/migrations/${migration}.sql`, 'utf8')));
    }
    for (const [id, tenant] of [['w1', TENANT], ['w3', 't2']]) {
      await pool.query(`INSERT INTO tenants (id, tenant_id, slug, display_name, iam_realm, created_by) VALUES ($1,$1,$1,$1,$1,'test') ON CONFLICT DO NOTHING`, [tenant]);
      await pool.query(`INSERT INTO workspaces (id, tenant_id, slug, display_name, created_by) VALUES ($1,$2,$1,$1,'test')`, [id, tenant]);
    }
    await run(pool);
  } finally {
    await pool?.end();
    // pool.end() can resolve before the sockets are closed, and the forced drop would end those
    // connections with an error. No error listener is added: an error during a test still fails it.
    await Promise.all(closed);
    await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await admin.end();
  }
}

// ---- Knative: the Service and Secret objects the real projection writes --------------------------------
function fakeKnative() {
  const objects = new Map();
  let serial = 0;
  const missing = () => Object.assign(new Error('not found'), { statusCode: 404 });
  const request = async (method, path, body) => {
    if (path.includes('?')) return { items: [] };
    const stored = object => ({ ...structuredClone(object), metadata: { ...object.metadata, uid: object.metadata.uid ?? randomUUID(), resourceVersion: String(++serial) } });
    if (method === 'POST') {
      const key = `${path}/${body.metadata.name}`;
      if (objects.has(key)) throw Object.assign(new Error('exists'), { statusCode: 409 });
      objects.set(key, stored(body));
      return structuredClone(objects.get(key));
    }
    const found = objects.get(path);
    if (!found) throw missing();
    if (method === 'PUT') objects.set(path, stored({ ...body, metadata: { ...body.metadata, uid: found.metadata.uid } }));
    if (method === 'PATCH') objects.set(path, stored({ ...found, ...body, metadata: { ...found.metadata, ...body.metadata } }));
    if (method === 'DELETE') objects.delete(path);
    return structuredClone(objects.get(path) ?? {});
  };
  const only = kind => [...objects].filter(([key]) => key.includes(`/${kind}/`)).map(([, object]) => object);
  const env = () => only('services')[0].spec.template.spec.containers[0].env;
  return { request,
    // As a Service deployed before the mapping was recorded in it.
    forgetMapping: () => { for (const [key, object] of objects) if (key.includes('/services/')) {
      const container = object.spec.template.spec.containers[0];
      container.env = container.env.filter(entry => entry.name !== 'FN_SECRET_REFS');
    } },
    source: () => env().find(entry => entry.name === 'FN_SRC').value,
    projected: () => Object.fromEntries(Object.entries(only('secrets')[0]?.data ?? {}).map(([key, value]) => [key, Buffer.from(value, 'base64').toString()])) };
}

// ---- builder, upload, vault, worker ------------------------------------------------------------------
function fakeKube() {
  const objects = new Map();
  const request = async (method, path, body) => {
    const [, namespace, kind, name] = /\/namespaces\/([^/]+)\/(jobs|configmaps|secrets)(?:\/([^/]+))?$/.exec(path);
    const key = `${kind}/${namespace}/${name ?? body?.metadata?.name}`;
    if (method === 'POST') {
      const stored = structuredClone(body);
      if (kind === 'jobs') stored.metadata.uid = randomUUID();
      objects.set(key, stored);
      return { status: 201, body: stored };
    }
    if (method === 'GET') return objects.has(key) ? { status: 200, body: structuredClone(objects.get(key)) } : { status: 404, body: null };
    const found = objects.delete(key);
    return { status: found ? 200 : 404, body: null };
  };
  return { request, objects };
}

async function harness(pool, run) {
  const bao = fakeOpenBao();
  const vaultStore = createWorkspaceSecretStore(createVaultKvClient({ addr: 'http://bao.test', token: 'test-token', fetchImpl: bao.fetchImpl }));
  const kube = fakeKube();
  const objects = memoryObjects();
  const upload = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    // No worker is asked to prepare the component: each build serves as soon as it is uploaded.
    await fnBuildUpload({ pool, env: { ...env, NATIVE_WORKER_URL: '' }, req, rawBody: Buffer.concat(chunks), contentType: String(req.headers['content-type']),
      params: { buildId: /\/function-builds\/([^/]+)\/result$/.exec(req.url)[1] }, pythonAlphaClock: clock,
      pythonComponentObjects: objects, pythonSigningKeyReader: readSigningKey }, res);
  });
  const grants = createSecretGrantServer({ pool, vault: vaultStore, keySource, maxLifetimeSeconds: 60 });
  await Promise.all([upload, grants].map(server => new Promise(resolve => server.listen(0, '127.0.0.1', resolve))));
  const grantUrl = `http://127.0.0.1:${grants.address().port}${SECRET_GRANT_PATH}`;
  const runner = createBuildRunner({ pool, env, request: kube.request, graceMs: 0 });
  const knative = [];
  const cluster = fakeKnative();
  const context = (overrides = {}) => ({ pool, env, vaultStore, functionKubernetesRequest: cluster.request, identity: identity(), nativeExecutionKeySource: keySource,
    quotaOptions: { load: async () => { throw new Error('no governance'); } },
    knativeRuntime: { functionsEnabled: true, status: () => ({}), canServeWorkloads: () => true },
    deployKnativeService: async (...args) => { knative.push(args); }, ...overrides });
  const deploy = (body, overrides = {}) => FN_HANDLERS.fnDeploy(context({ params: overrides.actionId ? { actionId: overrides.actionId } : {},
    body: { workspaceId: 'w1', actionName: body.name ?? 'reader', source: { inlineCode: body.code ?? SOURCE },
      execution: { allowedHosts: body.hosts ?? [], runtime: body.runtime ?? 'python:3.12', ...(body.runtime ? { entrypoint: 'Main' } : { entrypoint: 'handle' }), ...(body.secrets ? { secrets: body.secrets.map(name => ({ name })) } : {}) } } }));
  let builds = 0;
  const seen = new Set();
  // The builder: takes the queued Job and uploads a component importing what the source uses.
  const build = async ({ sameComponent = false } = {}) => {
    await runner.tick();
    const [key, job] = [...kube.objects].find(([k]) => k.startsWith('jobs/') && !seen.has(k));
    seen.add(key);
    const name = job.metadata.name;
    const request = JSON.parse(kube.objects.get(`configmaps/fn-builds/${name}`).data['request.json']);
    const component = Buffer.from([0, 97, 115, 109, 13, 0, 1, 0, sameComponent ? builds : ++builds]);
    const input = fixture(component);
    const { allowance } = languageForBuild(request.language);
    const imports = [...allowance.sourceImports, ...allowance.secretsHelperImports];
    const form = new FormData();
    form.append('result.json', new Blob([JSON.stringify({ version: 1, status: 'succeeded', sourceDigest: request.sourceDigest, build: input.build,
      manifest: { ...input.manifest, imports, grants: [], effectiveConfiguration: {} } })], { type: 'application/json' }), 'result.json');
    form.append('component.wasm', new Blob([component]), 'component.wasm');
    const response = await fetch(`http://127.0.0.1:${upload.address().port}/v1/internal/function-builds/bld_${name.replace('fnbuild-', '')}/result`,
      { method: 'POST', headers: { authorization: `Bearer ${kube.objects.get(`secrets/fn-builds/${name}`).stringData.token}` }, body: form });
    assert.equal(response.status, 200, await response.text());
    kube.objects.get(key).status = { conditions: [{ type: 'Complete', status: 'True' }] };
    await runner.tick();
  };
  const secret = (handler, params, body, overrides = {}) => FN_HANDLERS[handler](context({ params: { workspaceId: 'w1', ...params }, body, ...overrides }));
  const set = async (name, value, overrides) => {
    const result = await secret('secretSet', {}, { secretName: name, secretValue: value }, overrides);
    assert.equal(result.statusCode, 201, JSON.stringify(result.body));
  };
  const ask = async (body, { url = grantUrl, method = 'POST' } = {}) => {
    const response = await realFetch(url, { method, ...(method === 'POST' ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}) });
    return { status: response.status, text: await response.text() };
  };

  // The worker: while the attempt runs it asks for every named secret, then answers without them.
  const realFetch = globalThis.fetch;
  const worker = { requests: [], read: [], during: async () => {}, answer: null };
  globalThis.fetch = async (url, options) => {
    if (String(url) === dispatcher.tokenUrl) return tokenResponse();
    if (String(url) !== 'http://worker/execute') return realFetch(url, options);
    const request = JSON.parse(options.body);
    worker.requests.push(request);
    for (const { name } of request.secrets?.refs ?? []) {
      const answer = await ask({ credential: request.signed_credential, secret_ref: name });
      worker.read.push({ name, status: answer.status, ...(answer.status === 200 ? JSON.parse(answer.text) : {}) });
    }
    await worker.during(request);
    return Response.json(worker.answer?.(request) ?? workerResult(request, { statusCode: 200, body: { ok: true } }));
  };
  const invoke = (actionId, overrides = {}) => FN_HANDLERS.fnInvoke(context({ params: { actionId }, body: { parameters: {} }, ...overrides }));
  try { await run({ context, deploy, build, secret, set, ask, invoke, worker, bao, knative, cluster, vaultStore, grantUrl }); }
  finally {
    globalThis.fetch = realFetch;
    for (const server of [upload, grants]) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
  }
}
const scenario = (name, run) => test(name, { skip: !process.env.DATABASE_URL && 'PostgreSQL unavailable' },
  () => database(pool => harness(pool, h => run({ ...h, pool }))));

const count = async (pool, table) => Number((await pool.query(`SELECT count(*) FROM ${table}`)).rows[0].count);
const revisionOf = async (pool, functionId) => {
  const scope = { tenant_id: TENANT, workspace_id: 'w1', function_id: functionId };
  const { revision_id } = await createActiveRevisionBinding(pool).read(scope);
  return { revision_id, ...(await createRevisionRuntimeReader(pool)(scope, revision_id)) };
};
const names = projection => projection.grants.filter(grant => grant.secretRef).map(grant => grant.secretRef.name);
const claimsOf = credential => JSON.parse(Buffer.from(credential.split('.')[1], 'base64url').toString('utf8'));
const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
function resign(claims, key = signingKeys.privateKey) {
  const input = `${encode({ alg: 'EdDSA', typ: 'JWT', kid: 'test-key' })}.${encode(claims)}`;
  return `${input}.${sign(null, Buffer.from(input), key).toString('base64url')}`;
}
// Every row of every table, as text.
async function databaseText(pool) {
  const { rows } = await pool.query(`SELECT table_schema, table_name FROM information_schema.tables
    WHERE table_type='BASE TABLE' AND table_schema NOT IN ('pg_catalog','information_schema')`);
  let text = '';
  for (const { table_schema: schema, table_name: table } of rows) {
    const client = await pool.connect();
    try { text += JSON.stringify((await client.query(`SELECT * FROM "${schema}"."${table}"`)).rows); }
    finally { client.release(); }
  }
  return text;
}

scenario('a deployment names at most 16 existing secrets of at least 8 characters; refusals name the secret and save nothing', async ({ pool, deploy, set, context }) => {
  await set('db-password', MARKER);
  await set('short-one', 'seven77');
  // Another tenant's secret is not this workspace's.
  await set('foreign', MARKER, { params: { workspaceId: 'w3' }, identity: identity({ tenantId: 't2', workspaceId: 'w3', workspaceIds: ['w3'] }) });
  const many = Array.from({ length: 17 }, (_, index) => `secret-${index}`);
  for (const [secrets, code, named] of [[many, 'TOO_MANY_SECRETS', 'secret-16'], [['db-password', 'absent'], 'SECRET_NOT_FOUND', 'absent'],
    [['short-one'], 'SECRET_TOO_SHORT', 'short-one'], [['foreign'], 'SECRET_NOT_FOUND', 'foreign']]) {
    const refused = await deploy({ secrets });
    assert.deepEqual([refused.statusCode, refused.body.code], [400, code], JSON.stringify(refused.body));
    assert.ok(refused.body.message.includes(`"${named}"`));
    assert.ok(!JSON.stringify(refused.body).includes('seven77'));
  }
  const unbuilt = await FN_HANDLERS.fnDeploy(context({ env: { ...env, FUNCTIONS_SOURCE_BUILD: 'off' }, params: {},
    body: { workspaceId: 'w1', actionName: 'unbuilt-reader', source: { inlineCode: SOURCE },
      execution: { runtime: 'python:3.12', secrets: ['db-password'] } } }));
  assert.deepEqual([unbuilt.statusCode, unbuilt.body.code, unbuilt.body.message],
    [400, 'SECRETS_NOT_SUPPORTED', 'Workspace secrets require a Function built from source.'], JSON.stringify(unbuilt.body));
  assert.equal(await count(pool, 'fn_actions'), 0);
  assert.equal(await count(pool, 'function_builds'), 0);
});

scenario('native secrets are named independently of env variables: names that share or reserve an alias deploy', async ({ pool, deploy, build, set, invoke, worker, context }) => {
  const chosen = ['api-key', 'api_key', 'node-options'];
  for (const name of chosen) await set(name, MARKER);
  const deployed = await deploy({ secrets: chosen });
  assert.equal(deployed.statusCode, 202, JSON.stringify(deployed.body));
  const fn = deployed.body.resourceId;
  await build();
  assert.deepEqual(names((await revisionOf(pool, fn)).projection), chosen);
  assert.equal((await invoke(fn)).body.status, 'completed');
  assert.deepEqual(worker.read.map(entry => [entry.name, entry.status]), chosen.map(name => [name, 200]));
  const stored = async () => (await pool.query('SELECT version_id, secret_refs FROM fn_action_versions WHERE resource_id=$1 ORDER BY version_number', [fn])).rows;
  const [first] = await stored();
  assert.deepEqual(first.secret_refs, [{ name: 'api-key', env: 'API_KEY' }, { name: 'api_key', env: 'SECRET_API_KEY' },
    { name: 'node-options', env: 'SECRET_NODE_OPTIONS' }]);
  // Reading the Function back works, and the console's redeployment with the returned aliases does too.
  const detail = await FN_HANDLERS.fnActionDetail(context({ params: { actionId: fn } }));
  assert.equal(detail.statusCode, 200, JSON.stringify(detail.body));
  const aliased = detail.body.secretReferences.map(ref => ({ name: ref.secretName, env: ref.mountAlias }));
  const redeploy = secrets => FN_HANDLERS.fnDeploy(context({ params: { actionId: fn }, body: { workspaceId: 'w1', actionName: 'reader',
    source: { inlineCode: `${SOURCE}# two\n` }, execution: { runtime: 'python:3.12', entrypoint: 'handle', secrets } } }));
  assert.equal((await redeploy(aliased)).statusCode, 202);
  await build();
  assert.deepEqual((await stored())[1].secret_refs, first.secret_refs);
  const rolled = await FN_HANDLERS.fnRollback(context({ params: { actionId: fn }, body: { versionId: first.version_id, reason: 'back' } }));
  assert.equal(rolled.statusCode, 202, JSON.stringify(rolled.body));
  const twice = await redeploy([{ name: 'api-key', env: 'ONE' }, { name: 'api-key', env: 'TWO' }]);
  assert.deepEqual([twice.statusCode, twice.body.code], [400, 'VALIDATION_ERROR']);
  // The Knative engine does project environment variables, and keeps both refusals.
  for (const secrets of [['api-key', 'api_key'], ['node-options']]) {
    const refused = await FN_HANDLERS.fnDeploy(context({ env: { ...env, FUNCTIONS_NATIVE_ALPHA: 'false' }, params: {}, body: { workspaceId: 'w1',
      actionName: 'knative-reader', source: { inlineCode: SOURCE }, execution: { runtime: 'nodejs:22', secrets: secrets.map(name => ({ name })) } } }));
    assert.deepEqual([refused.statusCode, refused.body.code], [400, 'VALIDATION_ERROR'], JSON.stringify(refused.body));
  }
});

scenario('each name is one grant of the revision and one capability of the credential, and a rollback brings the old list back', async ({ pool, deploy, build, set, invoke, worker, context }) => {
  await set('db-password', MARKER);
  await set('api-key', `${MARKER}-2`);
  const first = await deploy({ secrets: ['db-password'] });
  assert.equal(first.statusCode, 202, JSON.stringify(first.body));
  assert.equal(first.body.warnings, undefined);
  const fn = first.body.resourceId;
  await build();
  assert.deepEqual(names((await revisionOf(pool, fn)).projection), ['db-password']);
  assert.equal((await deploy({ secrets: ['api-key', 'db-password'], code: `${SOURCE}# two\n` }, { actionId: fn })).statusCode, 202);
  await build();
  const { projection, revision_id } = await revisionOf(pool, fn);
  assert.deepEqual(names(projection), ['api-key', 'db-password']);
  assert.equal(projection.grants.length, 5, 'the three base grants, and one per secret name');

  const call = await invoke(fn);
  assert.deepEqual([call.statusCode, call.body.status], [202, 'completed'], JSON.stringify(call.body));
  const [request] = worker.requests;
  assert.deepEqual(request.secrets, { version: '1', refs: [{ name: 'api-key' }, { name: 'db-password' }] });
  const claims = claimsOf(request.signed_credential);
  assert.equal(claims.aud, 'falcone-host-capabilities');
  assert.equal(claims.revision, revision_id);
  assert.ok(claims.exp - claims.iat <= 300);
  assert.deepEqual(claims.allowed_capabilities.map(grant => grant.secretRef?.name).filter(Boolean), ['api-key', 'db-password']);
  assert.equal(claims.allowed_capabilities.length, projection.grants.length);
  assert.equal(projection.budgets.max_host_calls, 1040);

  const versions = (await pool.query('SELECT version_id, version_number, secret_refs FROM fn_action_versions WHERE resource_id=$1 ORDER BY version_number', [fn])).rows;
  assert.deepEqual(versions.map(v => v.secret_refs.map(ref => ref.name)), [['db-password'], ['api-key', 'db-password']]);
  const rolled = await FN_HANDLERS.fnRollback(context({ params: { actionId: fn }, body: { versionId: versions[0].version_id, reason: 'back' } }));
  assert.equal(rolled.statusCode, 202, JSON.stringify(rolled.body));
  await build();
  assert.deepEqual(names((await revisionOf(pool, fn)).projection), ['db-password']);
  assert.ok(!(await databaseText(pool)).includes(MARKER));
});

scenario('a Function that names no secret is dispatched as before, and a source that calls falcone.secret is warned about', async ({ deploy, build, invoke, worker }) => {
  const deployed = await deploy({});
  assert.equal(deployed.statusCode, 202, JSON.stringify(deployed.body));
  assert.deepEqual(deployed.body.warnings.map(warning => warning.code), ['NO_SECRET_NAMED']);
  await build();
  assert.equal((await invoke(deployed.body.resourceId)).body.status, 'completed');
  const [request] = worker.requests;
  assert.equal(request.secrets, undefined);
  assert.equal(request.signed_credential, undefined);
});

scenario('the secret endpoint answers only the running attempt for its own names; every refusal is the same bytes', async ({ pool, deploy, build, set, invoke, worker, ask, grantUrl, vaultStore, bao }) => {
  await set('db-password', MARKER);
  await set('other-secret', `${MARKER}-other`);
  const fn = (await deploy({ secrets: ['db-password'] })).body.resourceId;
  await build();
  const refusals = [];
  const refused = async (label, body, options) => refusals.push([label, await ask(body, options)]);
  let good;
  worker.during = async (request) => {
    const credential = request.signed_credential;
    const claims = claimsOf(credential);
    const body = { credential, secret_ref: 'db-password' };
    good = await ask(body);
    const [head, payload, signature] = credential.split('.');
    await refused('altered signature', { ...body, credential: `${head}.${payload}.${signature[0] === 'A' ? 'B' : 'A'}${signature.slice(1)}` });
    await refused('altered claims', { ...body, credential: `${head}.${encode({ ...claims, tenant: 't2' })}.${signature}` });
    await refused('another tenant', { ...body, credential: resign({ ...claims, tenant: 't2', workspace: 'w3' }) });
    await refused('another audience', { ...body, credential: resign({ ...claims, aud: 'urn:worker' }) });
    await refused('expired', { ...body, credential: resign({ ...claims, iat: claims.iat - 120, exp: claims.iat - 60 }) });
    await refused('another key', { ...body, credential: resign(claims, generateKeyPairSync('ed25519').privateKey) });
    await refused('another attempt', { ...body, credential: resign({ ...claims, attempt: randomUUID() }) });
    await refused('a name of the workspace that is not granted', { ...body, secret_ref: 'other-secret' });
    await refused('unknown name', { ...body, secret_ref: 'absent' });
    await refused('invalid name', { ...body, secret_ref: '../db-password' });
    await refused('extra field', { ...body, tenant: TENANT });
    await refused('not JSON', '{');
    await refused('too large', JSON.stringify({ ...body, credential: 'a'.repeat(70 * 1024) }));
    await refused('another method', body, { method: 'GET' });
    await refused('another path', body, { url: `${grantUrl}/x` });
    // The same endpoint with the signing key retired.
    const retired = createSecretGrantServer({ pool, vault: vaultStore, maxLifetimeSeconds: 60,
      keySource: { getSigningKey: async () => ({ kid: 'next-key', key: signingKeys.privateKey }) } });
    await new Promise(resolve => retired.listen(0, '127.0.0.1', resolve));
    try { await refused('key removed', body, { url: `http://127.0.0.1:${retired.address().port}${SECRET_GRANT_PATH}` }); }
    finally { retired.closeAllConnections(); retired.close(); }
    bao.faults.set(`GET:tenants/${TENANT}/workspaces/w1/secrets/db-password`, 503);
    for (const key of new Set(bao.requests.map(entry => entry.key).filter(key => key.endsWith('/db-password')))) bao.faults.set(`GET:${key}`, 503);
    await refused('the store does not answer', body);
    bao.faults.clear();
  };
  assert.equal((await invoke(fn)).body.status, 'completed');
  assert.equal(good.status, 200);
  assert.deepEqual(JSON.parse(good.text), { value: MARKER, version: '1' });
  await refused('ended attempt', { credential: worker.requests[0].signed_credential, secret_ref: 'db-password' });
  assert.equal(refusals.length, 18);
  for (const [label, answer] of refusals) assert.deepEqual(answer, { status: 403, text: SECRET_GRANT_DENIAL }, label);
  assert.equal(await count(pool, 'function_secret_attempts'), 0);
  assert.ok(!routes.some(route => route.path === SECRET_GRANT_PATH), 'the public route table does not serve it');
});

scenario('a changed value is used by the next call without a build; reads are audited and the value is stored and logged nowhere', async ({ pool, deploy, build, set, secret, invoke, worker, knative, bao }) => {
  await set('db-password', MARKER);
  const fn = (await deploy({ secrets: ['db-password'] })).body.resourceId;
  await build();
  // A Function migrated from Knative keeps its Service name: replacing a value must not redeploy it.
  await pool.query("UPDATE fn_actions SET ksvc_name='old-service' WHERE resource_id=$1", [fn]);
  // A worker that echoes its request must not get the credential into the activation record.
  worker.answer = request => ({ ...workerResult(request, { statusCode: 200, body: { echo: request.signed_credential } }), logs: [`sent ${request.signed_credential}`] });
  assert.equal((await invoke(fn)).body.status, 'completed');
  const builds = await count(pool, 'function_builds');
  const replaced = await secret('secretReplace', { secretName: 'db-password' }, { secretValue: `${MARKER}-changed` });
  assert.equal(replaced.statusCode, 200, JSON.stringify(replaced.body));
  const reads = () => bao.requests.filter(entry => entry.method === 'GET' && entry.kind === 'data' && entry.key.endsWith('/db-password')).length;
  const before = reads();
  assert.equal((await invoke(fn)).body.status, 'completed');
  assert.equal(reads(), before + 1, 'read from the store for the request, not cached');
  assert.deepEqual(worker.read.map(entry => [entry.status, entry.value, entry.version]), [[200, MARKER, '1'], [200, `${MARKER}-changed`, '2']]);
  assert.equal(await count(pool, 'function_builds'), builds);
  assert.deepEqual(knative, []);
  const audit = (await pool.query("SELECT tenant_id, new_state FROM plan_audit_events WHERE action_type='workspace.function.secret.read' ORDER BY created_at")).rows;
  assert.equal(audit.length, 2);
  assert.equal(audit[0].tenant_id, TENANT);
  assert.deepEqual(audit[0].new_state, { workspaceId: 'w1', functionId: fn, versionNumber: 1, revisionId: (await revisionOf(pool, fn)).revision_id, secretName: 'db-password' });
  const stored = await databaseText(pool);
  assert.ok(stored.includes('db-password'), 'the search reads the tables');
  for (const text of [stored, written.join('\n')]) {
    assert.ok(!text.includes(MARKER));
    assert.ok(!text.includes(worker.requests[0].signed_credential.split('.')[2]));
  }
});

// ---- the end of an attempt ----------------------------------------------------------------------------
// A trigger makes one statement of one table fail, as a lost connection or a full disk would.
async function breakStatement(pool, table, operation, { once = false } = {}) {
  const name = `break_${table}_${operation.toLowerCase()}`;
  await pool.query(`CREATE SEQUENCE ${name}_seq`);
  await pool.query(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ DECLARE attempt BIGINT; BEGIN
    attempt := nextval('${name}_seq');
    IF attempt = 1 OR ${!once} THEN RAISE EXCEPTION '${name}'; END IF;
    RETURN ${operation === 'DELETE' ? 'OLD' : 'NEW'}; END $$`);
  await pool.query(`CREATE TRIGGER ${name} BEFORE ${operation} ON ${table} FOR EACH ROW EXECUTE FUNCTION ${name}()`);
  // How often the statement was tried.
  return async () => Number((await pool.query(`SELECT CASE WHEN is_called THEN last_value ELSE 0 END AS tried FROM ${name}_seq`)).rows[0].tried);
}
async function secretFunction({ deploy, build, set }) {
  await set('db-password', MARKER);
  const fn = (await deploy({ secrets: ['db-password'] })).body.resourceId;
  await build();
  return fn;
}
const askAgain = (ask, request) => ask({ credential: request.signed_credential, secret_ref: 'db-password' });
const denied = { status: 403, text: SECRET_GRANT_DENIAL };

for (const once of [true, false]) {
  scenario(`the right ends with the call although the clean-up fails ${once ? 'once' : 'every time'}`, async ({ pool, deploy, build, set, invoke, worker, ask }) => {
    const fn = await secretFunction({ deploy, build, set });
    const tried = await breakStatement(pool, 'function_secret_attempts', 'DELETE', { once });
    assert.equal((await invoke(fn)).body.status, 'completed');
    assert.equal(worker.read[0].status, 200);
    assert.equal(await tried(), 1);
    assert.equal(await count(pool, 'function_secret_attempts'), 1, 'the row stayed');
    assert.deepEqual(await askAgain(ask, worker.requests[0]), denied);
  });
}

const failure = (status, result) => request => ({ ...workerResult(request), status, class: 'terminal', result });
const functionError = failure('failure', { status: 502, code: 'execution_failed', message: 'ValueError: no', detail: { reason: 'handler_failed' }, retryable: false });
for (const [label, end] of [
  ['a result', null],
  ['a Function error', { answer: functionError }],
  ['a worker error', { during: async () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'UND_ERR_SOCKET' } }); } }],
  ['a timeout', { during: async () => { throw new DOMException('timed out', 'TimeoutError'); } }],
  ['a timeout the worker reports', { answer: failure('timeout', { status: 504, code: 'timeout', message: 'deadline', detail: { reason: 'max_runtime_exceeded' }, retryable: false }) }],
  ['a cancellation', { answer: failure('cancelled', { status: 499, code: 'cancelled', message: 'cancelled', detail: { reason: 'cancelled' }, retryable: false }) }],
  ['a lost connection', { during: async () => { throw Object.assign(new TypeError('terminated'), { cause: { code: 'ECONNRESET' } }); } }],
  ['a worker answer that is not a result', { answer: () => ({ nonsense: true }) }],
  ['a revision that is still starting', { answer: failure('failure', { status: 502, code: 'execution_failed', message: 'starting', detail: { reason: 'artifact_unavailable' }, retryable: true }) }],
]) {
  scenario(`after ${label} the credential is refused, with the row still there`, async ({ pool, deploy, build, set, invoke, worker, ask }) => {
    const fn = await secretFunction({ deploy, build, set });
    await breakStatement(pool, 'function_secret_attempts', 'DELETE');
    if (end?.answer) worker.answer = end.answer;
    if (end?.during) worker.during = end.during;
    await invoke(fn);
    assert.equal(worker.read[0].status, 200, 'the running attempt got its secret');
    assert.equal(await count(pool, 'function_secret_attempts'), 1);
    const { rows: [row] } = await pool.query('SELECT ended_at, deadline > NOW() AS in_time FROM function_secret_attempts');
    assert.ok(row.ended_at && row.in_time, 'refused because it ended, not because its deadline passed');
    assert.deepEqual(await askAgain(ask, worker.requests[0]), denied);
  });
}

scenario('when no final write succeeds, the right ends at the deadline of the attempt', async ({ pool, deploy, build, set, invoke, worker, ask }) => {
  const fn = await secretFunction({ deploy, build, set });
  await breakStatement(pool, 'function_secret_attempts', 'DELETE');
  await breakStatement(pool, 'fn_activations', 'INSERT');
  // The same state a control plane that dies during the call leaves behind.
  // A short time limit of the Function, so its attempt has a deadline this test can wait for.
  await pool.query(`UPDATE fn_action_versions SET timeout_ms=3000, plain_settings='{}' WHERE resource_id=$1`, [fn]);
  await assert.rejects(invoke(fn), /break_fn_activations_insert/);
  const { rows: [row] } = await pool.query('SELECT ended_at, deadline FROM function_secret_attempts');
  assert.equal(row.ended_at, null);
  assert.ok(row.deadline.getTime() <= Date.now() + 3000);
  assert.ok(claimsOf(worker.requests[0].signed_credential).exp * 1000 <= row.deadline.getTime());
  assert.equal((await askAgain(ask, worker.requests[0])).status, 200);
  await new Promise(resolve => setTimeout(resolve, row.deadline.getTime() - Date.now() + 100));
  assert.deepEqual(await askAgain(ask, worker.requests[0]), denied);
});

scenario('the deadline in the database ends the right although the credential is still valid', async ({ pool, deploy, build, set, invoke, worker, ask }) => {
  const fn = await secretFunction({ deploy, build, set });
  let answer;
  worker.during = async request => {
    await pool.query(`UPDATE function_secret_attempts SET deadline=NOW() - INTERVAL '1 millisecond'`);
    answer = await askAgain(ask, request);
  };
  await invoke(fn);
  assert.deepEqual(answer, denied);
});

scenario('an attempt that ends while the value is read from the store gets no answer', async ({ pool, deploy, build, set, invoke, worker, vaultStore }) => {
  const fn = await secretFunction({ deploy, build, set });
  const slow = createSecretGrantServer({ pool, keySource, maxLifetimeSeconds: 60, vault: { readValue: async (...args) => {
    await pool.query('UPDATE function_secret_attempts SET ended_at=NOW()');
    return vaultStore.readValue(...args);
  } } });
  await new Promise(resolve => slow.listen(0, '127.0.0.1', resolve));
  let answer;
  worker.during = async request => {
    const response = await fetch(`http://127.0.0.1:${slow.address().port}${SECRET_GRANT_PATH}`,
      { method: 'POST', body: JSON.stringify({ credential: request.signed_credential, secret_ref: 'db-password' }) });
    answer = { status: response.status, text: await response.text() };
  };
  try { await invoke(fn); }
  finally { slow.closeAllConnections(); slow.close(); }
  assert.deepEqual(answer, denied);
});

for (const [label, change] of [
  ['the invocation completes', null],
  ['the deadline passes', `UPDATE function_secret_attempts SET deadline=NOW() - INTERVAL '1 millisecond'`],
  ['the Function is being deleted', `UPDATE fn_actions SET lifecycle_status='deletion_pending'`],
]) {
  scenario(`no value is answered when ${label} while the audit write is blocked`, async ({ pool, deploy, build, set, invoke, worker, vaultStore }) => {
    const fn = await secretFunction({ deploy, build, set });
    const slow = createSecretGrantServer({ pool, vault: vaultStore, keySource, maxLifetimeSeconds: 60, answerMs: 30_000 });
    await new Promise(resolve => slow.listen(0, '127.0.0.1', resolve));
    const blocker = await pool.connect();
    let pending;
    const release = () => blocker.query('SELECT pg_advisory_unlock_all()');
    worker.during = async request => {
      await blocker.query('SELECT pg_advisory_lock(hashtext($1)::int8)', [`audit:${TENANT}`]);
      pending = fetch(`http://127.0.0.1:${slow.address().port}${SECRET_GRANT_PATH}`,
        { method: 'POST', body: JSON.stringify({ credential: request.signed_credential, secret_ref: 'db-password' }) })
        .then(async response => ({ status: response.status, text: await response.text() }));
      const waiting = async () => (await blocker.query(`SELECT 1 FROM pg_locks WHERE locktype='advisory' AND NOT granted
        AND database=(SELECT oid FROM pg_database WHERE datname=current_database())`)).rowCount;
      for (let tries = 0; !await waiting(); tries += 1) {
        assert.ok(tries < 500, 'the request never reached its audit write');
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      if (change) await blocker.query(change);
    };
    try {
      assert.equal((await invoke(fn)).body.status, 'completed');
      if (!change) assert.equal(await count(pool, 'function_secret_attempts'), 0, 'the attempt is over');
      await release();
      assert.deepEqual(await pending, denied);
    } finally {
      await release();
      blocker.release();
      slow.closeAllConnections();
      slow.close();
    }
  });
}

scenario('two running attempts of one Function end separately, and a retry does not reopen the first', async ({ pool, deploy, build, set, invoke, worker, ask }) => {
  const fn = await secretFunction({ deploy, build, set });
  await breakStatement(pool, 'function_secret_attempts', 'DELETE');
  const release = [];
  const arrived = [];
  const running = [0, 1].map(index => new Promise(resolve => { arrived[index] = resolve; }));
  worker.during = () => new Promise(resolve => { const index = release.push(resolve) - 1; arrived[index](); });
  const first = invoke(fn);
  await running[0];
  const second = invoke(fn);
  await running[1];
  const [one, two] = worker.requests;
  release[0]();
  await first;
  assert.deepEqual(await askAgain(ask, one), denied);
  assert.equal((await askAgain(ask, two)).status, 200);
  release[1]();
  await second;
  assert.deepEqual(await askAgain(ask, two), denied);
  worker.during = async () => {};
  await invoke(fn);
  assert.deepEqual(worker.read.map(entry => entry.status), [200, 200, 200]);
  assert.notEqual(worker.requests[2].attempt_id, one.attempt_id);
  assert.deepEqual(await askAgain(ask, one), denied);
});

const KNATIVE_SOURCE = 'def main(params):\n    return {"engine": "knative"}\n';
const deployToKnative = async context => {
  const result = await FN_HANDLERS.fnDeploy(context({ env: { ...env, FUNCTIONS_NATIVE_ALPHA: 'false' }, deployKnativeService: undefined, params: {},
    body: { workspaceId: 'w1', actionName: 'reader', source: { inlineCode: KNATIVE_SOURCE },
      execution: { runtime: 'python:3.12', secrets: [{ name: 'db-password', env: 'DB' }] } } }));
  assert.equal(result.statusCode, 202, JSON.stringify(result.body));
  return result.body.resourceId;
};
const rotate = async (secret, value) => {
  const result = await secret('secretReplace', { secretName: 'db-password' }, { secretValue: value });
  assert.equal(result.statusCode, 200, JSON.stringify(result.body));
  return result.body;
};
const select = (pool, functionId, backend) => pool.query(
  'UPDATE function_backend_selections SET backend=$2, generation=generation+1 WHERE resource_id=$1', [functionId, backend]);

scenario('a pending native migration keeps the answering Knative Service up to date and on its own source', async ({ context, deploy, set, secret, cluster }) => {
  await set('db-password', MARKER);
  const fn = await deployToKnative(context);
  assert.deepEqual(cluster.projected(), { DB: MARKER });
  // Queued, never built: Knative still answers. This definition names no secret any more.
  assert.equal((await deploy({ code: 'def handle(params):\n    return params\n' }, { actionId: fn })).statusCode, 202);
  const body = await rotate(secret, `${MARKER}-pending`);
  assert.deepEqual(body.affectedFunctions ?? [], []);
  assert.deepEqual(cluster.projected(), { DB: `${MARKER}-pending` });
  assert.equal(cluster.source(), KNATIVE_SOURCE);
});

scenario('a secret rotated around backend switches reaches the Knative Service with the source it runs', async ({ pool, context, deploy, build, set, secret, cluster }) => {
  await set('db-password', MARKER);
  const fn = await deployToKnative(context);
  assert.equal((await deploy({ secrets: ['db-password'] }, { actionId: fn })).statusCode, 202);
  await build();
  // Native selected: the retained Service is refreshed too, so switching back finds the current value.
  await rotate(secret, `${MARKER}-native`);
  assert.deepEqual(cluster.projected(), { DB: `${MARKER}-native` });
  assert.equal(cluster.source(), KNATIVE_SOURCE);
  await select(pool, fn, 'knative');
  await rotate(secret, `${MARKER}-back`);
  assert.deepEqual(cluster.projected(), { DB: `${MARKER}-back` });
  assert.equal(cluster.source(), KNATIVE_SOURCE);
});

for (const rollback of [true, false]) {
  scenario(`with ${rollback ? 'a rolled back' : 'the latest'} Knative version and a queued migration, a rotation keeps the deployed secret mapping`, async ({ pool, context, deploy, set, secret, cluster }) => {
    const values = { 'db-password': MARKER, 'other-password': `${MARKER}-other` };
    for (const [name, value] of Object.entries(values)) await set(name, value);
    const fn = await deployToKnative(context);
    const onKnative = (handler, body) => FN_HANDLERS[handler](context({ env: { ...env, FUNCTIONS_NATIVE_ALPHA: 'false' },
      deployKnativeService: undefined, params: { actionId: fn }, body }));
    // Identical source and env names; only the secret behind DB differs.
    const second = await onKnative('fnDeploy', { workspaceId: 'w1', actionName: 'reader', source: { inlineCode: KNATIVE_SOURCE },
      execution: { runtime: 'python:3.12', secrets: [{ name: 'other-password', env: 'DB' }] } });
    assert.equal(second.statusCode, 202, JSON.stringify(second.body));
    if (rollback) {
      const { rows: [first] } = await pool.query('SELECT version_id FROM fn_action_versions WHERE resource_id=$1 AND version_number=1', [fn]);
      const rolled = await onKnative('fnRollback', { versionId: first.version_id, reason: 'back' });
      assert.equal(rolled.statusCode, 202, JSON.stringify(rolled.body));
    }
    const deployed = rollback ? 'db-password' : 'other-password';
    assert.deepEqual(cluster.projected(), { DB: values[deployed] });
    // A queued native migration: Knative still answers.
    assert.equal((await deploy({ code: 'def handle(params):\n    return params\n' }, { actionId: fn })).statusCode, 202);
    let expected = values[deployed];
    for (const rotated of ['db-password', 'other-password']) {
      const next = `${MARKER}-${rotated}-next`;
      const result = await secret('secretReplace', { secretName: rotated }, { secretValue: next });
      assert.equal(result.statusCode, 200, JSON.stringify(result.body));
      if (rotated === deployed) expected = next;
      assert.deepEqual(cluster.projected(), { DB: expected }, `${deployed} stays mapped after ${rotated} changed`);
    }
    assert.equal(cluster.source(), KNATIVE_SOURCE);
  });
}

scenario('a Knative Service without a recorded mapping is not rewritten when the kept versions disagree', async ({ pool, context, deploy, set, secret, cluster }) => {
  await set('db-password', MARKER);
  await set('other-password', `${MARKER}-other`);
  const fn = await deployToKnative(context);
  const again = await FN_HANDLERS.fnDeploy(context({ env: { ...env, FUNCTIONS_NATIVE_ALPHA: 'false' }, deployKnativeService: undefined,
    params: { actionId: fn }, body: { workspaceId: 'w1', actionName: 'reader', source: { inlineCode: KNATIVE_SOURCE },
      execution: { runtime: 'python:3.12', secrets: [{ name: 'other-password', env: 'DB' }] } } }));
  assert.equal(again.statusCode, 202, JSON.stringify(again.body));
  assert.equal((await deploy({ code: 'def handle(params):\n    return params\n' }, { actionId: fn })).statusCode, 202);
  cluster.forgetMapping();
  const result = await secret('secretReplace', { secretName: 'db-password' }, { secretValue: `${MARKER}-new` });
  assert.equal(result.statusCode, 502, JSON.stringify(result.body));
  assert.deepEqual(result.body.pendingResources, [{ resourceId: fn, reason: 'projection_or_cleanup_failed' }]);
  assert.deepEqual(cluster.projected(), { DB: `${MARKER}-other` });
});

scenario('a secret a live version names cannot be deleted, and the answer names the Functions', async ({ deploy, build, set, secret }) => {
  await set('db-password', MARKER);
  const fn = (await deploy({ secrets: ['db-password'] })).body.resourceId;
  const refusedFor = async () => {
    const refused = await secret('secretDelete', { secretName: 'db-password' });
    assert.deepEqual([refused.statusCode, refused.body.code], [409, 'SECRET_IN_USE'], JSON.stringify(refused.body));
    assert.deepEqual(refused.body.functions, [{ resourceId: fn, actionName: 'reader' }]);
    assert.ok(refused.body.message.includes('reader'));
  };
  await refusedFor(); // while its build is queued
  await build();
  await refusedFor();
  // The next version names none; until it is built the active one still does.
  assert.equal((await deploy({ code: 'def handle(params):\n    return params\n' }, { actionId: fn })).statusCode, 202);
  await refusedFor();
  await build();
  assert.equal((await secret('secretDelete', { secretName: 'db-password' })).statusCode, 204);
});

scenario('a value that cannot be read is answered as 503 without the name, to the API and to a flow step', async ({ pool, deploy, build, set, invoke, worker, context, ask }) => {
  await set('db-password', MARKER);
  const fn = (await deploy({ secrets: ['db-password'] })).body.resourceId;
  await build();
  worker.answer = request => ({ ...workerResult(request), status: 'failure', class: 'retryable',
    result: { status: 503, code: 'SECRET_UNAVAILABLE', message: 'A secret of this function is not available.', detail: { reason: 'secret_unavailable' }, retryable: true } });
  const api = await invoke(fn);
  assert.deepEqual([api.statusCode, api.body.code, api.body.message], [503, 'SECRET_UNAVAILABLE', "A secret of this Function can't be read now."], JSON.stringify(api.body));
  assert.ok(!JSON.stringify(api.body).includes('db-password'));
  // The refusal as sent is one the public document allows, body and header.
  const published = JSON.parse(readFileSync(new URL('../../../control-plane-executor/openapi/control-plane.openapi.json', import.meta.url), 'utf8'));
  const response = published.paths['/v1/functions/actions/{resourceId}/invocations'].post.responses['503'];
  const ajv = new Ajv({ strict: false, validateFormats: false });
  const validate = ajv.compile({ ...response.content['application/json'].schema, components: published.components });
  assert.ok(validate(api.body), JSON.stringify(validate.errors));
  assert.ok(ajv.validate(response.headers['Retry-After'].schema, api.headers['Retry-After']), JSON.stringify(api.headers));

  const directory = await mkdtemp(join(tmpdir(), 'flow-secret-'));
  try {
    const keys = generateKeyPairSync('ed25519');
    await writeFile(join(directory, 'public.pem'), keys.publicKey.export({ type: 'spki', format: 'pem' }));
    const rawBody = Buffer.from(JSON.stringify({ operationId: 'op', attemptId: 'attempt', actionId: fn, params: {} }));
    const iat = Math.floor(Date.now() / 1000);
    const unsigned = `${encode({ alg: 'EdDSA', typ: 'JWT', kid: 'kid' })}.${encode({ iss: 'issuer', aud: 'audience', sub: 'worker',
      tenantId: TENANT, workspaceId: 'w1', runId: 'run-a', iat, nbf: iat, exp: iat + 60, jti: 'jti',
      bodySha256: createHash('sha256').update(rawBody).digest('hex') })}`;
    // The flow-run tables belong to the executor; only that lookup is answered here.
    const flowPool = { connect: pool.connect.bind(pool), query: async (sql, args) => sql.includes('public.flow_execution_credentials')
      ? { rows: sql.includes('flow_native_runs') ? [{ flow_id: 'flow-a' }] : [] } : pool.query(sql, args) };
    const invokeFromFlow = () => fnFlowInvoke(context({ pool: flowPool, identity: null, params: { runId: 'run-a' }, rawBody,
      env: { ...env, FLOW_FUNCTIONS_ISSUER: 'issuer', FLOW_FUNCTIONS_AUDIENCE: 'audience', FLOW_FUNCTIONS_CALLER: 'worker',
        FLOW_FUNCTIONS_KEY_ID: 'kid', FLOW_FUNCTIONS_PUBLIC_KEY_FILE: join(directory, 'public.pem') },
      req: { headers: { authorization: `Bearer ${unsigned}.${sign(null, Buffer.from(unsigned), keys.privateKey).toString('base64url')}` } } }));
    const flow = await invokeFromFlow();
    assert.deepEqual([flow.statusCode, flow.body.code], [503, 'SECRET_UNAVAILABLE'], JSON.stringify(flow.body));
    // A flow step's attempt ends like any other call's, also when the clean-up fails.
    await breakStatement(pool, 'function_secret_attempts', 'DELETE');
    worker.answer = null;
    assert.equal((await invokeFromFlow()).body.status, 'success');
    assert.equal(worker.read.at(-1).status, 200);
    assert.equal(await count(pool, 'function_secret_attempts'), 1);
    assert.deepEqual(await askAgain(ask, worker.requests.at(-1)), denied);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('the listener starts only for a native installation that names its port', async () => {
  const vault = {};
  assert.equal(await startSecretGrantServer({ env, pool: {}, vault }), null);
  assert.equal(await startSecretGrantServer({ env: { ...env, FUNCTIONS_NATIVE_ALPHA: 'false', FUNCTIONS_SECRET_GRANT_PORT: '0' }, pool: {}, vault }), null);
  const server = await startSecretGrantServer({ env: { ...env, FUNCTIONS_SECRET_GRANT_PORT: '0' }, pool: {}, vault });
  assert.ok(server.address().port > 0);
  server.close();
});

scenario('hosts and secrets are independent, revision grants never mix, and rollback restores hosts', async ({ pool, deploy, build, set, invoke, worker, context }) => {
  await set('db-password', MARKER);
  for (const [index, [secrets, hosts]] of [ [[], []], [['db-password'], []], [[], ['api.example.com']], [['db-password'], ['api.example.com']] ].entries()) {
    const result = await deploy({ name: `combination-${index}`, secrets, hosts });
    assert.equal(result.statusCode, 202, JSON.stringify(result.body));
    await build();
    const fn = result.body.resourceId;
    const initial = await revisionOf(pool, fn);
    const projection = initial.projection;
    const network = grants => grants.filter(grant => grant.family === 'http' && !grant.secretRef).flatMap(grant => grant.scope.hosts);
    assert.deepEqual(network(projection.grants), hosts);
    assert.deepEqual(names(projection), secrets);
    await invoke(fn);
    const request = worker.requests.at(-1);
    assert.deepEqual(network(request.credential.allowed_capabilities), hosts);
    assert.deepEqual(request.secrets?.refs.map(ref => ref.name) ?? [], secrets);
    assert.equal(Boolean(request.signed_credential), secrets.length > 0);
    if (index !== 3) continue;
    const first = (await pool.query('SELECT * FROM fn_action_versions WHERE resource_id=$1', [fn])).rows[0];
    const changed = await deploy({ name: `combination-${index}`, secrets, hosts: ['other.example.com'] }, { actionId: fn });
    assert.equal(changed.statusCode, 202);
    assert.deepEqual(changed.functionEgressAudit, { addedHosts: ['other.example.com'], removedHosts: ['api.example.com'] });
    const waiting = await FN_HANDLERS.fnVersions(context({ params: { actionId: fn } }));
    assert.equal(waiting.statusCode, 200);
    assert.equal(waiting.body.items.find(version => version.versionId === first.version_id).rollbackEligible, true, 'a host-only update makes the still-serving version restorable');
    await build({ sameComponent: true });
    const changedRevision = await revisionOf(pool, fn);
    assert.notEqual(changedRevision.revision_id, initial.revision_id, 'the same component bytes with different host grants form different revisions');
    assert.deepEqual(network(changedRevision.projection.grants), ['other.example.com']);
    await invoke(fn);
    assert.deepEqual(network(worker.requests.at(-1).credential.allowed_capabilities), ['other.example.com']);
    assert.deepEqual(names((await revisionOf(pool, fn)).projection), secrets);
    const retained = await createRevisionRuntimeReader(pool)({ tenant_id: TENANT, workspace_id: 'w1', function_id: fn }, initial.revision_id);
    assert.deepEqual(network(retained.projection.grants), ['api.example.com']);
    assert.deepEqual(names(retained.projection), secrets);
    const rollback = await FN_HANDLERS.fnRollback(context({ params: { actionId: fn }, body: { versionId: first.version_id } }));
    assert.equal(rollback.statusCode, 202, JSON.stringify(rollback.body));
    await build({ sameComponent: true });
    const restored = await revisionOf(pool, fn);
    assert.equal(restored.revision_id, initial.revision_id);
    assert.deepEqual(network(restored.projection.grants), hosts);
    await invoke(fn);
    assert.deepEqual(network(worker.requests.at(-1).credential.allowed_capabilities), hosts);
    assert.deepEqual(names((await revisionOf(pool, fn)).projection), secrets);
  }
});

scenario('host declarations require deploy authorization and invalid lists save no Function or build', async ({ pool, deploy, context }) => {
  const forbidden = await FN_HANDLERS.fnDeploy(context({ identity: identity({ roles: ['workspace_viewer'] }), params: {},
    body: { workspaceId: 'w1', actionName: 'forbidden', source: { inlineCode: SOURCE }, execution: { runtime: 'python:3.12', allowedHosts: ['api.example.com'] } } }));
  assert.equal(forbidden.statusCode, 403);
  for (const hosts of [['UPPER.example.com'], ['api.example.com:443'], ['127.0.0.1'], ['console.example.org'], Array.from({ length: 11 }, (_, i) => `api${i}.example.com`)]) {
    const result = await deploy({ hosts });
    assert.equal(result.statusCode, 400, JSON.stringify(result.body));
    assert.equal(result.body.code, 'HTTP_HOST_NOT_ALLOWED');
  }
  for (const runtime of ['go:1.26', 'java:21', 'dotnet:10']) {
    const unbuilt = await FN_HANDLERS.fnDeploy(context({ env: { ...env, FUNCTIONS_SOURCE_BUILD: 'off' }, params: {},
      body: { workspaceId: 'w1', actionName: 'unbuilt', source: { inlineCode: SOURCE }, execution: { runtime, allowedHosts: ['api.example.com'] } } }));
    const prebuilt = await FN_HANDLERS.fnDeploy(context({ params: {},
      body: { workspaceId: 'w1', actionName: 'prebuilt', prebuiltComponent: {}, execution: { runtime, allowedHosts: ['api.example.com'] } } }));
    for (const result of [unbuilt, prebuilt]) assert.deepEqual([result.statusCode, result.body.code, result.body.message],
      [400, 'HTTP_NOT_SUPPORTED', 'Internet access requires a Function built from source.'], JSON.stringify(result.body));
  }
  for (const settings of [{ FUNCTION_EGRESS_ENABLED: 'false' }, { FUNCTION_EGRESS_ALLOWED_HOSTS: 'other.example.com' }]) {
    const result = await FN_HANDLERS.fnDeploy(context({ env: { ...env, ...settings }, params: {},
      body: { workspaceId: 'w1', actionName: 'refused', source: { inlineCode: SOURCE }, execution: { runtime: 'python:3.12', allowedHosts: ['api.example.com'] } } }));
    assert.equal(result.statusCode, 400);
    assert.equal(result.body.code, settings.FUNCTION_EGRESS_ENABLED === 'false' ? 'HTTP_EGRESS_DISABLED' : 'HTTP_HOST_NOT_ALLOWED');
    assert.equal(result.body.message, `${settings.FUNCTION_EGRESS_ENABLED === 'false'
      ? 'This installation does not allow outside calls'
      : 'This host is not allowed by the installation'}: "api.example.com".`);
  }
  assert.equal((await pool.query('SELECT * FROM fn_actions')).rows.length, 0);
  assert.equal((await pool.query('SELECT * FROM function_builds')).rows.length, 0);
});
