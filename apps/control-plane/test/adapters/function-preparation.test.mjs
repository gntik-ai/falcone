// #2388: an updated Function takes over only when the workers have prepared it. Real PostgreSQL with the
// real Function store, HTTP worker doubles and a Kubernetes pod-list double.
import { languageForBuild } from '../../function-builds/languages.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import Ajv2020 from 'ajv/dist/2020.js';
import YAML from 'yaml';
import { FN_HANDLERS } from '../../fn-handlers.mjs';
import * as store from '../../tenant-store.mjs';
import { fnBuildUpload } from '../../function-builds/upload.mjs';
import { claimQueuedBuilds, sourceDigestOf } from '../../function-builds/store.mjs';
import { createPreparer } from '../../function-builds/preparer.mjs';
import { pinSynchronousInvoke } from '../../synchronous-native-invoke.mjs';
import { listPythonComponents } from '../../functions-api/revisions/component-list.mjs';
import { forwardMigration } from '../../governance-schema.mjs';
import { identity as dispatcher, tokenResponse } from '../../../../tests/support/native-dispatch-fixture.mjs';
import { env as baseEnv, fixture, memoryObjects, readSigningKey, clock as alphaClock } from '../../../../tests/support/python-component.mjs';

const TENANT = 't1';

// Real answers must satisfy the published schemas. Only the fields of this change are judged: the action
// carries older fields (nativeEngine, source) that these documents describe on their own.
const documents = [
  YAML.parse(readFileSync(new URL('../../../../docs/contracts/serverless/functions-api/openapi.v1.7.yaml', import.meta.url), 'utf8')),
  JSON.parse(readFileSync(new URL('../../../control-plane-executor/openapi/control-plane.openapi.json', import.meta.url), 'utf8')),
];
function assertContract(action) {
  for (const document of documents) {
    const { FunctionAction: published, FunctionBuildSummary: build } = document.components.schemas;
    for (const field of ['preparingVersionNumber', 'activeVersionNumber']) {
      assert.ok(published.properties[field], `${field} is declared`);
      assert.ok(action[field] === null || Number.isInteger(action[field]), field);
    }
    const validate = new Ajv2020({ strict: false, validateFormats: false }).compile(build);
    assert.equal(validate(JSON.parse(JSON.stringify(action.latestBuild))), true, JSON.stringify(validate.errors));
  }
}
const SERVICE_URL = 'http://fn-worker.fn-pool.svc:8080/v1/execute';
const env = {
  ...baseEnv, FUNCTIONS_NATIVE_ALPHA_ALLOWLIST: '', FUNCTIONS_SOURCE_BUILD: 'beta', FUNCTIONS_SOURCE_BUILD_TESTERS: 'tess',
  NATIVE_WORKER_URL: SERVICE_URL, NATIVE_DISPATCHER_TOKEN_URL: dispatcher.tokenUrl, NATIVE_DISPATCHER_CLIENT_ID: dispatcher.clientId,
  NATIVE_DISPATCHER_SECRET_FILE: dispatcher.clientSecretFile, NATIVE_WORKER_AUDIENCE: dispatcher.audience,
  NATIVE_ADMISSION_AUDIENCE: 'urn:admission', NATIVE_OCI_SHIM_AUDIENCE: 'urn:oci-shim',
  NATIVE_IMAGE_INTAKE_AUDIENCE: 'urn:image-intake', NATIVE_IMAGE_ASSEMBLER_AUDIENCE: 'urn:image-assembler',
};
const identity = { sub: 'u-tess', username: 'tess', tenantId: TENANT, workspaceId: 'w1', workspaceIds: ['w1'], roles: ['workspace_owner'] };
const workerIdentity = { sub: 'worker', isServiceAccount: true, tenantId: TENANT, workspaceId: 'w1' };
const later = seconds => () => new Date(Date.now() + seconds * 1000);
const sourceOf = n => `def handle(args):\n    return {"version": ${n}}\n`;
const componentOf = n => Buffer.from([0, 97, 115, 109, 13, 0, 1, 0, n]);

// A worker answers for every digest what `answer(digest)` says; a number is an HTTP status.
async function workerDouble(initial = 'ready') {
  const double = { answer: initial, requests: [] };
  const server = http.createServer(async (req, res) => {
    let text = '';
    for await (const chunk of req) text += chunk;
    const body = text ? JSON.parse(text) : {};
    double.requests.push({ url: req.url, authorization: req.headers.authorization, body });
    const answer = typeof double.answer === 'function' ? double.answer(body.digests[0]) : double.answer;
    if (typeof answer === 'number') { res.writeHead(answer); return res.end('{}'); }
    const component = typeof answer === 'string' ? { state: answer } : answer;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ version: '1', type: 'component_status', components: [{ digest: body.digests[0], ...component }] }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  double.port = server.address().port;
  double.close = () => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); });
  return double;
}
const podOf = (port, name = 'fn-worker') => ({
  metadata: { name: `${name}-${port}`, ownerReferences: [{ kind: 'ReplicaSet', name: `${name}-abc` }] },
  spec: { containers: [{ ports: [{ name: 'execute', containerPort: port }] }] },
  status: { podIP: '127.0.0.1', conditions: [{ type: 'Ready', status: 'True' }] },
});

async function harness(run) {
  const schema = `preparation_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, options: `-c search_path=${schema},public` });
  const workers = [];
  try {
    await store.ensureSchema(pool);
    for (const name of ['126-revision-route-storage', '127-revision-runtime-manifest']) {
      await pool.query(forwardMigration(readFileSync(new URL(`../../../../packages/provisioning-orchestrator/src/migrations/${name}.sql`, import.meta.url), 'utf8')));
    }
    const objects = memoryObjects();
    const world = { pool, objects, env: { ...env }, pods: null };
    world.worker = async answer => { const double = await workerDouble(answer); workers.push(double); return double; };
    // By default the address is only a Service: the list of workers is incomplete.
    world.service = await world.worker('ready');
    world.fetch = (url, options) => url === dispatcher.tokenUrl ? tokenResponse()
      : fetch(url.replace('http://fn-worker.fn-pool.svc:8080', `http://127.0.0.1:${world.service.port}`), options);
    world.kube = async (method, path) => {
      assert.equal(method, 'GET');
      assert.equal(path, '/api/v1/namespaces/fn-pool/pods?labelSelector=app.kubernetes.io%2Fname%3Dfn-worker');
      if (!world.pods) throw Object.assign(new Error('forbidden'), { code: 'KUBE_HTTP_403' });
      return { status: 200, body: { items: world.pods } };
    };
    world.preparer = (options = {}) => createPreparer({ pool, env: world.env, request: world.kube, fetchImpl: world.fetch, objects, ...options });
    await run(world);
  } finally {
    await Promise.all(workers.map(worker => worker.close()));
    await pool.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  }
}
const postgres = (name, run) => test(name, { skip: !process.env.DATABASE_URL && 'PostgreSQL unavailable', timeout: 120_000 }, () => harness(run));

function context(world, overrides = {}) {
  return {
    pool: world.pool, env: world.env, identity, quotaOptions: { load: async () => { throw new Error('no governance'); } },
    store: { ...store, getWorkspace: async () => ({ id: 'w1', tenant_id: TENANT, slug: 'w1' }), countTenantFunctions: async () => 0 },
    knativeRuntime: { functionsEnabled: true, status: () => ({ state: 'ready' }), canServeWorkloads: () => true },
    deployKnativeService() { throw new Error('a native Function must not touch Knative'); },
    functionBuildRunner: { cancel: async () => {}, kick() {} }, ...overrides,
  };
}
const body = (n, name = 'hello', limits) => ({ workspaceId: 'w1', actionName: name, source: { inlineCode: sourceOf(n) },
  execution: { runtime: 'python:3.12', entrypoint: 'handle', ...(limits ? { limits } : {}) } });

async function deploy(world, n, name, limits, overrides = {}) {
  const response = await FN_HANDLERS.fnDeploy(context(world, { params: {}, body: body(n, name, limits), ...overrides }));
  assert.equal(response.statusCode, 202, JSON.stringify(response.body));
  return { fn: response.body.resourceId, buildId: response.body.buildId };
}

// What the builder does: take the one-time token of the claimed build and post the component.
async function claim(world) {
  const [claimed] = await claimQueuedBuilds(world.pool, { maxConcurrent: 10, perWorkspace: 10 });
  assert.ok(claimed, 'a queued build');
  return claimed;
}
async function upload(world, { build, token }, n) {
  const input = fixture(componentOf(n));
  // The source builder reports the current Python imports; the fixture's own are the prebuilt ones.
  input.manifest.imports = [...languageForBuild('python').allowance.imports];
  const form = new FormData();
  form.append('result.json', new Blob([JSON.stringify({ version: 1, status: 'succeeded', sourceDigest: build.source_digest,
    build: input.build, manifest: { ...input.manifest, grants: [], effectiveConfiguration: {} } })]), 'result.json');
  form.append('component.wasm', new Blob([componentOf(n)]), 'component.wasm');
  const request = new Response(form);
  const answer = {};
  await fnBuildUpload({ pool: world.pool, env: world.env, req: { headers: { authorization: `Bearer ${token}` } },
    rawBody: Buffer.from(await request.arrayBuffer()), contentType: request.headers.get('content-type'),
    params: { buildId: build.build_id }, pythonAlphaClock: alphaClock, pythonComponentObjects: world.objects, pythonSigningKeyReader: readSigningKey },
  { writeHead(status) { answer.status = status; }, end(payload) { answer.body = JSON.parse(payload); } });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
}
async function publish(world, n, name, limits) {
  const deployed = await deploy(world, n, name, limits);
  await upload(world, await claim(world), n);
  return deployed;
}
// A first version in service.
async function serving(world, name, limits) {
  const deployed = await publish(world, 1, name, limits);
  await world.preparer({ clock: later(121) }).tick();
  assert.equal((await buildRow(world, deployed.buildId)).status, 'succeeded');
  return deployed;
}

const buildRow = async (world, buildId) => (await world.pool.query('SELECT * FROM function_builds WHERE build_id=$1', [buildId])).rows[0];
const actionRow = async (world, fn) => (await world.pool.query('SELECT * FROM fn_actions WHERE resource_id=$1', [fn])).rows[0];
const routed = async (world, fn) => (await world.pool.query('SELECT targets FROM function_route_generations WHERE function_id=$1 ORDER BY generation DESC LIMIT 1', [fn])).rows[0]?.targets?.[0]?.revision_id ?? null;
const activeNumber = async (world, fn) => (await world.pool.query("SELECT version_number FROM fn_action_versions WHERE resource_id=$1 AND status='active'", [fn])).rows.map(row => row.version_number);
const detail = async (world, fn) => {
  const { body } = await FN_HANDLERS.fnActionDetail(context(world, { params: { actionId: fn } }));
  if (body.latestBuild) assertContract(body);
  return body;
};
const builds = async (world, fn) => (await FN_HANDLERS.fnBuilds(context(world, { params: { actionId: fn } }))).body;
const call = async (world, fn) => pinSynchronousInvoke(context(world), await actionRow(world, fn));
const calledRevision = async (world, fn) => (await call(world, fn)).snapshot?.revision.revision_id;

postgres('calls stay on the active version until every listed worker says prepared', async world => {
  const { fn } = await serving(world, 'hello', { timeoutMs: 5000 });
  const first = await routed(world, fn);
  const ready = await world.worker('ready');
  const preparing = await world.worker('preparing');
  world.pods = [podOf(ready.port), podOf(preparing.port), podOf(1, 'other')];
  world.pods.at(-1).metadata.ownerReferences[0].name = 'unrelated-abc';
  const update = await publish(world, 2, 'hello', { timeoutMs: 1000 });
  await world.preparer().tick();

  assert.equal((await buildRow(world, update.buildId)).status, 'preparing');
  assert.equal(await routed(world, fn), first);
  const pinned = await call(world, fn);
  assert.equal(pinned.snapshot.revision.revision_id, first);
  assert.equal(pinned.snapshot.projection.budgets.timeout_ms, 5000, 'the answering version keeps its own limit');
  const shown = await detail(world, fn);
  assert.deepEqual([shown.status, shown.preparingVersionNumber, shown.activeVersionNumber, shown.latestBuild.status, shown.latestBuild.previousVersionServing],
    ['active', 2, 1, 'preparing', true]);
  const listed = await builds(world, fn);
  assert.deepEqual([listed.items[0].versionNumber, listed.activeVersionNumber, listed.preparingVersionNumber], [2, 1, 2]);
  // The workers are asked as execute is: bearer token, component_status, the artifact digest.
  assert.deepEqual(preparing.requests[0].body, { version: '1', type: 'component_status', digests: [(await buildRow(world, update.buildId)).artifact_digest] });
  assert.equal(preparing.requests[0].url, '/v1/components');
  assert.match(preparing.requests[0].authorization, /^Bearer /);
  const { components } = await listPythonComponents(world.pool, workerIdentity, { env: world.env, clock: alphaClock, objects: world.objects });
  assert.deepEqual(components.map(item => item.active).sort(), [false, true], 'the worker receives the new component');

  preparing.answer = 'ready';
  await world.preparer().tick();
  assert.equal((await buildRow(world, update.buildId)).status, 'succeeded');
  assert.notEqual(await calledRevision(world, fn), first);
  assert.deepEqual(await activeNumber(world, fn), [2]);
  const after = await detail(world, fn);
  assert.deepEqual([after.preparingVersionNumber, after.activeVersionNumber], [null, 2]);
});

postgres('behind a Service only the 120-second rule activates, and only while the worker answers', async world => {
  const { fn } = await serving(world);
  const first = await routed(world, fn);
  const update = await publish(world, 2);
  await world.preparer().tick();
  assert.equal((await buildRow(world, update.buildId)).status, 'preparing', 'ready from one address proves nothing');
  world.service.answer = 'preparing';
  await world.preparer({ clock: later(100) }).tick();
  assert.equal(await routed(world, fn), first);
  // A new preparer is a restarted control plane: the row holds everything.
  await world.preparer({ clock: later(121) }).tick();
  assert.equal((await buildRow(world, update.buildId)).status, 'succeeded');
  assert.notEqual(await routed(world, fn), first);
});

postgres('unknown, refused, odd and unreachable answers never activate and end the update after ten minutes', async world => {
  const { fn } = await serving(world);
  const first = await routed(world, fn);
  const update = await publish(world, 2);
  for (const answer of ['unknown', 401, 500, 'nonsense', { state: 'failed', reason: 'invented' }, { state: 'ready', reason: 'compile_failed' }]) {
    world.service.answer = answer;
    await world.preparer({ clock: later(300) }).tick();
    assert.equal((await buildRow(world, update.buildId)).status, 'preparing', JSON.stringify(answer));
  }
  await world.preparer({ clock: later(300), fetchImpl: url => { if (url === dispatcher.tokenUrl) return tokenResponse(); throw new TypeError('unreachable'); } }).tick();
  assert.equal(await routed(world, fn), first);
  world.service.answer = 'unknown';
  await world.preparer({ clock: later(601) }).tick();
  const row = await buildRow(world, update.buildId);
  assert.deepEqual([row.status, row.code], ['failed', 'PREPARE_TIMEOUT']);
  assert.equal(await calledRevision(world, fn), first);
  assert.deepEqual(await activeNumber(world, fn), [1]);
});

postgres('a version the worker cannot prepare fails with its reason and the old version stays', async world => {
  const { fn } = await serving(world);
  const first = await routed(world, fn);
  let n = 1;
  for (const reason of ['artifact_signature_invalid', 'artifact_unavailable', 'artifact_rejected', 'compile_failed']) {
    world.service.answer = { state: 'failed', reason };
    const update = await publish(world, ++n);
    await world.preparer().tick();
    const row = await buildRow(world, update.buildId);
    assert.deepEqual([row.status, row.code], ['failed', reason.toUpperCase()]);
    assert.match(row.message, new RegExp(`\\(${reason}\\)`));
    assert.equal(await routed(world, fn), first);
    assert.deepEqual(await activeNumber(world, fn), [1]);
  }
});

postgres('an older worker without the question works as before', async world => {
  const { fn } = await serving(world);
  const first = await routed(world, fn);
  for (const [n, status] of [[2, 404], [3, 405]]) {
    world.service.answer = status;
    const update = await publish(world, n);
    await world.preparer().tick();
    assert.equal((await buildRow(world, update.buildId)).status, 'succeeded');
    assert.notEqual(await routed(world, fn), first);
  }
});

postgres('a newer update replaces the one being prepared, which never becomes active', async world => {
  const { fn } = await serving(world);
  world.service.answer = 'preparing';
  const second = await publish(world, 2);
  const secondRevision = (await buildRow(world, second.buildId)).revision_id;
  const third = await deploy(world, 3);
  assert.deepEqual([(await buildRow(world, second.buildId)).status, (await buildRow(world, second.buildId)).code], ['failed', 'SUPERSEDED']);
  world.service.answer = 'ready';
  await world.preparer({ clock: later(700) }).tick();
  await upload(world, await claim(world), 3);
  await world.preparer({ clock: later(121) }).tick();
  assert.equal((await buildRow(world, third.buildId)).status, 'succeeded');
  assert.equal(await routed(world, fn), (await buildRow(world, third.buildId)).revision_id);
  const routes = (await world.pool.query('SELECT targets FROM function_route_generations WHERE function_id=$1', [fn])).rows;
  assert.ok(routes.every(row => row.targets[0].revision_id !== secondRevision));
  assert.deepEqual(await activeNumber(world, fn), [3]);
});

postgres('delete during preparation leaves nothing that can activate', async world => {
  const { fn } = await serving(world);
  world.service.answer = 'preparing';
  const update = await publish(world, 2);
  const revision = await routed(world, fn);
  const response = await FN_HANDLERS.fnDelete(context(world, { params: { actionId: fn } }));
  assert.equal(response.statusCode, 202, JSON.stringify(response.body));
  await world.preparer({ clock: later(700) }).tick();
  assert.equal(await actionRow(world, fn), undefined);
  assert.equal(await routed(world, fn), revision);
  const row = await buildRow(world, update.buildId);
  assert.ok(!row || row.status === 'failed', row?.status);
});

postgres('rollback during preparation replaces it and also waits for the worker', async world => {
  const { fn } = await serving(world);
  await publish(world, 2);
  await world.preparer({ clock: later(121) }).tick();
  const second = await routed(world, fn);
  world.service.answer = 'preparing';
  const third = await publish(world, 3);
  const versions = (await FN_HANDLERS.fnVersions(context({ ...world }, { params: { actionId: fn } }))).body;
  assert.ok(versions, 'versions are listed');
  const target = (await store.listFnActionVersions(world.pool, fn)).find(row => row.version_number === 1);
  const response = await FN_HANDLERS.fnRollback(context(world, { params: { actionId: fn }, body: { versionId: target.version_id } }));
  assert.equal(response.statusCode, 202, JSON.stringify(response.body));
  assert.equal((await buildRow(world, third.buildId)).code, 'SUPERSEDED');
  assert.deepEqual(await activeNumber(world, fn), [2]);
  await upload(world, await claim(world), 1);
  await world.preparer().tick();
  assert.equal(await routed(world, fn), second, 'the rolled back version is not active before the worker has it');
  world.service.answer = 'ready';
  await world.preparer({ clock: later(121) }).tick();
  assert.equal((await buildRow(world, response.body.buildId)).status, 'succeeded');
  assert.notEqual(await routed(world, fn), second);
  assert.deepEqual(await activeNumber(world, fn), [1]);
});

// Version 1 serves while version 2 waits: restoring version 1 is the way to cancel the update.
for (const stage of ['queued', 'building', 'preparing', 'failed']) {
  postgres(`restoring the serving version cancels an update that is ${stage}`, async world => {
    const { fn } = await serving(world, 'hello', { timeoutMs: 5000 });
    const first = await routed(world, fn);
    const versions = async () => (await FN_HANDLERS.fnVersions(context(world, { params: { actionId: fn } }))).body.items;
    const eligible = async () => (await versions()).filter(item => item.rollbackEligible).map(item => item.versionNumber);
    assert.deepEqual(await eligible(), [], 'nothing to restore before an update');
    assert.equal((await detail(world, fn)).rollbackAvailable, false);

    world.service.answer = stage === 'failed' ? { state: 'failed', reason: 'compile_failed' } : 'preparing';
    const update = await deploy(world, 2, 'hello', { timeoutMs: 1000 });
    let claimed = stage === 'queued' ? null : await claim(world);
    if (stage === 'preparing' || stage === 'failed') await upload(world, claimed, 2);
    if (stage === 'failed') await world.preparer().tick();
    assert.equal((await buildRow(world, update.buildId)).status, stage);
    const secondRevision = (await buildRow(world, update.buildId)).revision_id;
    assert.deepEqual(await eligible(), [1]);
    assert.equal((await detail(world, fn)).rollbackAvailable, true);

    const target = (await versions()).find(item => item.versionNumber === 1);
    const response = await FN_HANDLERS.fnRollback(context(world, { params: { actionId: fn }, body: { versionId: target.versionId } }));
    assert.equal(response.statusCode, 202, JSON.stringify(response.body));
    const cancelled = await buildRow(world, update.buildId);
    assert.deepEqual([cancelled.status, cancelled.code], ['failed', stage === 'failed' ? 'COMPILE_FAILED' : 'SUPERSEDED']);
    const action = await actionRow(world, fn);
    assert.deepEqual([action.source_code, action.timeout_ms], [sourceOf(1), 5000]);
    assert.deepEqual(await eligible(), []);
    assert.equal((await detail(world, fn)).rollbackAvailable, false);

    // The worker is ready and the control plane restarts: the cancelled version still never takes over.
    world.service.answer = 'ready';
    await world.preparer({ clock: later(700) }).tick();
    assert.equal(await routed(world, fn), first);
    assert.deepEqual(await activeNumber(world, fn), [1]);
    await upload(world, await claim(world), 1);
    await world.preparer({ clock: later(121) }).tick();
    assert.equal((await buildRow(world, response.body.buildId)).status, 'succeeded');
    assert.deepEqual(await activeNumber(world, fn), [1]);
    assert.equal(await calledRevision(world, fn), await routed(world, fn));
    if (secondRevision) assert.notEqual(await routed(world, fn), secondRevision);
    const routes = (await world.pool.query('SELECT targets FROM function_route_generations WHERE function_id=$1', [fn])).rows;
    assert.ok(routes.every(row => !secondRevision || row.targets[0]?.revision_id !== secondRevision));
  });
}

postgres('a first deployment being prepared offers no version to restore', async world => {
  world.service.answer = 'preparing';
  const first = await publish(world, 1);
  const [version] = (await FN_HANDLERS.fnVersions(context(world, { params: { actionId: first.fn } }))).body.items;
  assert.equal(version.rollbackEligible, false);
  const response = await FN_HANDLERS.fnRollback(context(world, { params: { actionId: first.fn }, body: { versionId: version.versionId } }));
  assert.equal(response.statusCode, 409, JSON.stringify(response.body));
});

postgres('a first upload that commits while a second deployment starts stays routed and active', async world => {
  world.service.answer = 'preparing';
  const first = await deploy(world, 1);
  const claimed = await claim(world);
  const blocker = await world.pool.connect();
  const waiting = async count => {
    for (;;) {
      const { rows } = await world.pool.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type='Lock' AND query LIKE '%fn_actions%FOR UPDATE%'");
      if (rows[0].n >= count) return;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  };
  await blocker.query('BEGIN');
  await blocker.query('SELECT 1 FROM fn_actions WHERE resource_id=$1 FOR UPDATE', [first.fn]);
  const uploading = upload(world, claimed, 1);
  await waiting(1);
  const deploying = deploy(world, 2);
  await waiting(2);
  await blocker.query('COMMIT');
  blocker.release();
  const [, second] = await Promise.all([uploading, deploying]);
  const revision = (await buildRow(world, first.buildId)).revision_id;
  assert.equal((await buildRow(world, first.buildId)).status, 'succeeded');
  assert.equal(await routed(world, first.fn), revision);
  assert.deepEqual(await activeNumber(world, first.fn), [1]);

  await upload(world, await claim(world), 2);
  world.service.answer = { state: 'failed', reason: 'compile_failed' };
  await world.preparer().tick();
  assert.equal((await buildRow(world, second.buildId)).status, 'failed');
  assert.equal(await routed(world, first.fn), revision);
  assert.deepEqual(await activeNumber(world, first.fn), [1]);
});

postgres('a first deployment is called as before while prepared, and fails only when a worker says so', async world => {
  world.service.answer = 'unknown';
  const first = await publish(world, 1);
  await world.preparer().tick();
  let shown = await detail(world, first.fn);
  assert.deepEqual([shown.status, shown.preparingVersionNumber, shown.activeVersionNumber, shown.latestBuild.previousVersionServing], ['active', 1, null, false]);
  assert.equal(await calledRevision(world, first.fn), (await buildRow(world, first.buildId)).revision_id);
  await world.preparer({ clock: later(601) }).tick();
  assert.equal((await buildRow(world, first.buildId)).status, 'succeeded');

  const other = await publish(world, 1, 'other');
  world.service.answer = { state: 'failed', reason: 'artifact_rejected' };
  await world.preparer().tick();
  shown = await detail(world, other.fn);
  assert.deepEqual([shown.status, shown.activeVersionId, shown.activeVersionNumber, shown.latestBuild.status], ['build_failed', null, null, 'failed']);
  const inventory = (await FN_HANDLERS.fnInventory(context(world, { params: { workspaceId: 'w1' } }))).body;
  const listed = inventory.actions.find(action => action.resourceId === other.fn);
  assert.deepEqual([listed.status, listed.activeVersionId], ['build_failed', null]);
  assert.equal(await routed(world, other.fn), null);
});

postgres('a full pool ends the update and keeps the serving component listed', async world => {
  const { fn } = await serving(world);
  const first = await routed(world, fn);
  world.env.FUNCTIONS_NATIVE_POOL_BYTES = String(componentOf(1).length);
  const update = await publish(world, 2);
  const { components } = await listPythonComponents(world.pool, workerIdentity, { env: world.env, clock: alphaClock, objects: world.objects });
  assert.deepEqual(components.map(item => item.revision_id), [first]);
  await world.preparer().tick();
  const row = await buildRow(world, update.buildId);
  assert.deepEqual([row.status, row.code], ['failed', 'POOL_FULL']);
  assert.equal(await routed(world, fn), first);
});

postgres('two control planes at once activate once', async world => {
  const { fn } = await serving(world);
  world.pods = [podOf(world.service.port)];
  const update = await publish(world, 2);
  const generations = async () => (await world.pool.query('SELECT count(*)::int AS n FROM function_route_generations WHERE function_id=$1', [fn])).rows[0].n;
  const selection = async () => (await world.pool.query('SELECT generation FROM function_backend_selections WHERE resource_id=$1', [fn])).rows[0].generation;
  const before = [await generations(), await selection()];
  await Promise.all([world.preparer().tick(), world.preparer().tick()]);
  assert.equal((await buildRow(world, update.buildId)).status, 'succeeded');
  assert.deepEqual([await generations(), await selection()], [before[0] + 1, before[1] + 1]);
});

// Every statement of a deploy and of a rollback fails in turn: what they save is all there or absent.
postgres('an interrupted deploy or rollback saves everything or nothing', async world => {
  const { fn } = await serving(world);
  await publish(world, 2);
  await world.preparer({ clock: later(121) }).tick();
  world.service.answer = 'preparing';
  await publish(world, 3);
  const state = async () => (await Promise.all([
    'SELECT version, source_code FROM fn_actions ORDER BY resource_id',
    'SELECT version_number, status FROM fn_action_versions ORDER BY version_number',
    'SELECT status, code, version_number FROM function_builds ORDER BY created_at',
    'SELECT targets FROM function_route_generations ORDER BY generation',
  ].map(sql => world.pool.query(sql)))).map(result => result.rows);
  const interrupted = async (failAt, run) => {
    let statements = 0;
    const faulty = { totalCount: 0, query: (...args) => world.pool.query(...args), connect: async () => {
      const client = await world.pool.connect();
      return { release: error => client.release(error), connect() {}, query: (...args) => {
        if (++statements === failAt) throw new Error('interrupted');
        return client.query(...args);
      } };
    } };
    try { await run(faulty); return { statements, failed: false }; }
    catch (error) {
      if (error.message !== 'interrupted') throw error;
      return { statements, failed: true };
    }
  };
  const target = (await store.listFnActionVersions(world.pool, fn)).find(row => row.version_number === 1);
  for (const [label, run] of [
    ['deploy', pool => deploy(world, 4, 'hello', undefined, { pool })],
    ['rollback', async pool => {
      const response = await FN_HANDLERS.fnRollback(context(world, { pool, params: { actionId: fn }, body: { versionId: target.version_id } }));
      assert.equal(response.statusCode, 202, JSON.stringify(response.body));
    }],
  ]) {
    const before = await state();
    let failAt = 1;
    for (;; failAt++) {
      const result = await interrupted(failAt, run);
      if (!result.failed) break;
      const now = await state();
      // Only a failure after COMMIT (releasing the secret lock) may leave the change in place.
      if (JSON.stringify(now) !== JSON.stringify(before)) {
        assert.equal(now[2].at(-1).status, 'queued', `${label} at statement ${failAt}`);
        assert.equal(now[2].at(-2).code, 'SUPERSEDED', `${label} at statement ${failAt}`);
        break;
      }
    }
    assert.ok(failAt > 6, `${label} was interrupted at ${failAt} statements`);
    assert.equal(sourceDigestOf((await actionRow(world, fn)).source_code), (await world.pool.query('SELECT source_digest FROM function_builds ORDER BY created_at DESC LIMIT 1')).rows[0].source_digest);
  }
});

// A prebuilt component (operator path, with or without source builds) waits for the worker like a build.
for (const sourceBuild of ['beta', 'off']) {
  postgres(`a prebuilt update takes over only when prepared, source builds ${sourceBuild}`, async world => {
    const { fn } = await serving(world, 'hello', { timeoutMs: 5000 });
    const first = await routed(world, fn);
    world.env.FUNCTIONS_NATIVE_ALPHA_ALLOWLIST = fn;
    world.env.FUNCTIONS_SOURCE_BUILD = sourceBuild;
    world.service.answer = 'preparing';
    await deploy(world, 2, 'hello', { timeoutMs: 1000 });
    const prebuilt = async n => {
      const component = fixture(componentOf(n));
      component.sourceDigest = sourceDigestOf(sourceOf(2));
      const response = await FN_HANDLERS.fnDeploy(context(world, { params: { actionId: fn },
        body: { actionName: 'hello', prebuiltComponent: component },
        pythonAlphaClock: alphaClock, pythonComponentObjects: world.objects, pythonSigningKeyReader: readSigningKey }));
      assert.equal(response.statusCode, 200, JSON.stringify(response.body));
      assert.deepEqual(response.body.projection.grants.filter(grant => grant.family === 'http'), [], 'a prebuilt upload cannot add an unnamed destination');
      return response.body.revision.revision_id;
    };
    const second = await prebuilt(2);
    await world.preparer().tick();
    assert.equal(await routed(world, fn), first);
    assert.equal(await calledRevision(world, fn), first);
    assert.deepEqual(await activeNumber(world, fn), [1]);
    // The preparation is visible in detail, inventory and the builds route, with either switch value.
    const inventory = async () => (await FN_HANDLERS.fnInventory(context(world, { params: { workspaceId: 'w1' } }))).body
      .actions.find(action => action.resourceId === fn);
    for (const shown of [await detail(world, fn), await inventory()]) {
      assert.deepEqual([shown.status, shown.latestBuild.status, shown.preparingVersionNumber, shown.activeVersionNumber, shown.latestBuild.previousVersionServing],
        ['active', 'preparing', 2, 1, true]);
    }
    const listed = await builds(world, fn);
    assert.deepEqual([listed.items[0].status, listed.preparingVersionNumber, listed.activeVersionNumber], ['preparing', 2, 1]);
    if (sourceBuild === 'off') assert.equal(listed.items.length, 1, 'earlier source builds stay hidden');
    const one = await FN_HANDLERS.fnBuilds(context(world, { params: { actionId: fn, buildId: listed.items[0].buildId } }));
    assert.equal(one.statusCode, 200);
    const { components } = await listPythonComponents(world.pool, workerIdentity, { env: world.env, clock: alphaClock, objects: world.objects });
    assert.deepEqual(components.map(item => item.active).sort(), [false, true]);

    world.service.answer = { state: 'failed', reason: 'compile_failed' };
    await world.preparer().tick();
    assert.equal(await routed(world, fn), first);
    assert.deepEqual(await activeNumber(world, fn), [1]);
    for (const shown of [await detail(world, fn), await inventory()]) {
      assert.deepEqual([shown.status, shown.latestBuild.status, shown.latestBuild.code, shown.preparingVersionNumber, shown.activeVersionNumber],
        ['active', 'failed', 'COMPILE_FAILED', null, 1]);
      assert.match(shown.latestBuild.message, /\(compile_failed\)/);
    }
    assert.equal((await builds(world, fn)).items[0].code, 'COMPILE_FAILED');

    world.service.answer = 'preparing';
    assert.equal(await prebuilt(2), second);
    world.service.answer = 'ready';
    await world.preparer({ clock: later(121) }).tick();
    assert.equal(await routed(world, fn), second);
    assert.equal(await calledRevision(world, fn), second);
    assert.deepEqual(await activeNumber(world, fn), [2]);
    // The preparation record alone never makes a Function eligible: the operator's list still decides.
    world.env.FUNCTIONS_NATIVE_ALPHA_ALLOWLIST = '';
    world.env.FUNCTIONS_SOURCE_BUILD = 'beta';
    await world.pool.query("DELETE FROM function_builds WHERE function_id=$1 AND NOT prebuilt", [fn]);
    assert.equal((await call(world, fn)).refusal?.statusCode !== undefined, true);
  });
}

// A rollback restores an older definition and leaves the latest-version counter where it was.
postgres('a prebuilt component after a rollback belongs to the restored version and runs with its limits', async world => {
  const { fn } = await serving(world, 'hello', { timeoutMs: 5000 });
  await publish(world, 2, 'hello', { timeoutMs: 1000 });
  await world.preparer({ clock: later(121) }).tick();
  assert.deepEqual(await activeNumber(world, fn), [2]);
  const target = (await store.listFnActionVersions(world.pool, fn)).find(row => row.version_number === 1);
  const rollback = await FN_HANDLERS.fnRollback(context(world, { params: { actionId: fn }, body: { versionId: target.version_id } }));
  assert.equal(rollback.statusCode, 202, JSON.stringify(rollback.body));
  await upload(world, await claim(world), 1);
  await world.preparer({ clock: later(121) }).tick();
  assert.equal((await actionRow(world, fn)).version, 2);
  assert.deepEqual(await activeNumber(world, fn), [1]);
  const restored = await routed(world, fn);

  world.env.FUNCTIONS_NATIVE_ALPHA_ALLOWLIST = fn;
  world.service.answer = 'preparing';
  const component = fixture(componentOf(7));
  component.sourceDigest = sourceDigestOf(sourceOf(1));
  const response = await FN_HANDLERS.fnDeploy(context(world, { params: { actionId: fn },
    body: { actionName: 'hello', prebuiltComponent: component },
    pythonAlphaClock: alphaClock, pythonComponentObjects: world.objects, pythonSigningKeyReader: readSigningKey }));
  assert.equal(response.statusCode, 200, JSON.stringify(response.body));
  await world.preparer().tick();
  const open = await detail(world, fn);
  assert.deepEqual([open.latestBuild.status, open.preparingVersionNumber, open.activeVersionNumber], ['preparing', 1, 1]);
  assert.equal(await routed(world, fn), restored);

  world.service.answer = 'ready';
  await world.preparer({ clock: later(121) }).tick();
  assert.equal(await routed(world, fn), response.body.revision.revision_id);
  assert.deepEqual(await activeNumber(world, fn), [1]);
  assert.equal((await detail(world, fn)).activeVersionNumber, 1);
  assert.equal((await call(world, fn)).snapshot.projection.budgets.timeout_ms, 5000);
});

postgres('a rollback while a prebuilt version 3 is being prepared never activates version 3', async world => {
  const { fn } = await serving(world, 'hello', { timeoutMs: 5000 });
  await publish(world, 2);
  await world.preparer({ clock: later(121) }).tick();
  world.service.answer = 'preparing';
  await deploy(world, 3);
  world.env.FUNCTIONS_NATIVE_ALPHA_ALLOWLIST = fn;
  const component = fixture(componentOf(3));
  component.sourceDigest = sourceDigestOf(sourceOf(3));
  const response = await FN_HANDLERS.fnDeploy(context(world, { params: { actionId: fn },
    body: { actionName: 'hello', prebuiltComponent: component },
    pythonAlphaClock: alphaClock, pythonComponentObjects: world.objects, pythonSigningKeyReader: readSigningKey }));
  assert.equal(response.statusCode, 200, JSON.stringify(response.body));
  const target = (await store.listFnActionVersions(world.pool, fn)).find(row => row.version_number === 1);
  const rollback = await FN_HANDLERS.fnRollback(context(world, { params: { actionId: fn }, body: { versionId: target.version_id } }));
  assert.equal(rollback.statusCode, 202, JSON.stringify(rollback.body));
  world.service.answer = 'ready';
  await world.preparer({ clock: later(700) }).tick();
  assert.notEqual(await routed(world, fn), response.body.revision.revision_id);
  assert.deepEqual(await activeNumber(world, fn), [2]);
  await upload(world, await claim(world), 1);
  await world.preparer({ clock: later(121) }).tick();
  assert.deepEqual(await activeNumber(world, fn), [1]);
});

// Settings changed without a new build: the open preparation no longer is what the Function is.
postgres('a preparation whose definition changed is not activated', async world => {
  const { fn } = await serving(world);
  const first = await routed(world, fn);
  world.service.answer = 'preparing';
  const update = await publish(world, 2);
  await world.pool.query('UPDATE fn_actions SET timeout_ms=2000 WHERE resource_id=$1', [fn]);
  world.service.answer = 'ready';
  await world.preparer({ clock: later(121) }).tick();
  const row = await buildRow(world, update.buildId);
  assert.deepEqual([row.status, row.code], ['failed', 'DEFINITION_CHANGED']);
  assert.equal(await routed(world, fn), first);
  assert.deepEqual(await activeNumber(world, fn), [1]);
});
