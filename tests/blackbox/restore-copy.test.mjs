import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import http from 'node:http';
import { generateKeyPairSync } from 'node:crypto';
import pg from 'pg';
import { createControlPlaneServer } from '../../apps/control-plane-executor/src/runtime/server.mjs';
import { createConnectionRegistry } from '../../apps/control-plane-executor/src/runtime/connection-registry.mjs';
import { createFlowExecutor, createFlowStore } from '../../apps/control-plane-executor/src/runtime/flow-executor.mjs';
import { createTriggerStore, createFlowTriggerRegistry, createNativeScheduleGateway, createNativeScheduleRunner } from '../../apps/control-plane-executor/src/runtime/flow-trigger-registry.mjs';
import { createPublicFlowHooks, reconcilePublicHooks } from '../../apps/control-plane-executor/src/runtime/public-flow-hooks.mjs';
import { createNativeRunStore, createBackendLocator } from '../../apps/control-plane-executor/src/runtime/workflow-backend.mjs';
import { createNativeCohort } from '../../apps/control-plane-executor/src/runtime/flow-native-cohort.mjs';
import { applyGovernanceSchema } from '../../apps/control-plane/governance-schema.mjs';
import { ensureSchema as ensureControlPlaneSchema } from '../../apps/control-plane/tenant-store.mjs';
import { FN_HANDLERS } from '../../apps/control-plane/fn-handlers.mjs';
import { routes } from '../../apps/control-plane/routes.mjs';
import { createBackgroundRunner } from '../../apps/control-plane/function-background.mjs';
import { createBuildRunner } from '../../apps/control-plane/function-builds/runner.mjs';
import { fnBuildUpload } from '../../apps/control-plane/function-builds/upload.mjs';
import { languageForBuild } from '../../apps/control-plane/function-builds/languages.mjs';
import { fetchPythonComponent } from '../../apps/control-plane/functions-api/revisions/python-component.mjs';
import { resolveHostSecret } from '../../apps/control-plane/function-secret-grant.mjs';
import { createVaultKvClient, createWorkspaceSecretStore } from '../../apps/control-plane/vault-secrets.mjs';
import { fakeOpenBao } from '../helpers/fake-openbao-kv.mjs';
import { clock as componentClock, env as componentEnv, fixture as componentFixture, memoryObjects, readSigningKey, hash } from '../support/python-component.mjs';
import { workerResult, tokenResponse, identity as dispatcher } from '../support/native-dispatch-fixture.mjs';

const run = promisify(execFile);
const databaseUrl = process.env.RESTORE_COPY_TEST_DATABASE_URL;

// Pass connection details through the child environment, never command arguments or a file.
function clientEnvironment(url) {
  const connection = new URL(url);
  return { ...process.env, PGHOST: connection.hostname, PGPORT: connection.port || '5432',
    PGUSER: decodeURIComponent(connection.username), PGPASSWORD: decodeURIComponent(connection.password),
    PGDATABASE: decodeURIComponent(connection.pathname.slice(1)),
    ...(connection.searchParams.has('sslmode') ? { PGSSLMODE: connection.searchParams.get('sslmode') } : {}) };
}

async function requireClients(pool) {
  const server = Number((await pool.query('SHOW server_version_num')).rows[0].server_version_num);
  for (const command of ['pg_dump', 'pg_restore']) {
    let version;
    try { version = (await run(command, ['--version'], { timeout: 5000 })).stdout; }
    catch (error) {
      throw new Error(`${command} is missing or cannot run; install PostgreSQL client ${Math.floor(server / 10000)} or newer before running test:restore-copy`, { cause: error });
    }
    const major = Number(/\(PostgreSQL\)\s+(\d+)/.exec(version)?.[1]);
    assert.ok(major >= Math.floor(server / 10000),
      `${command} ${major || 'unknown'} is older than PostgreSQL server ${Math.floor(server / 10000)}; install a compatible client`);
  }
}

// Compare every application row, including bytea and timestamps, in a stable SQL representation.
// This must run before runners, recovery work, or HTTP traffic can mutate the restored database.
async function rows(pool) {
  const tables = (await pool.query(`SELECT schemaname, tablename FROM pg_tables
    WHERE schemaname NOT IN ('pg_catalog', 'information_schema')
      AND schemaname NOT LIKE 'pg_toast%' ORDER BY schemaname, tablename`)).rows;
  const snapshot = {};
  for (const { schemaname, tablename } of tables) {
    const quote = value => `"${value.replaceAll('"', '""')}"`;
    const identifier = `${quote(schemaname)}.${quote(tablename)}`;
    snapshot[identifier] = (await pool.query(`SELECT to_jsonb(r)::text AS row FROM ${identifier} r ORDER BY to_jsonb(r)::text`)).rows;
  }
  return snapshot;
}

// Apply the same domain and governance migrations on both sides before enabling runners.
async function migrate(pool) {
  await ensureControlPlaneSchema(pool);
  await applyGovernanceSchema(pool, { repoRoot: process.cwd(), log: {} });
  await createFlowStore({ pool }).ensureSchema();
  await createTriggerStore({ pool }).ensureSchema();
  await createNativeRunStore(pool).ensureSchema();
  await createBackendLocator(pool).ensureSchema();
  await createNativeCohort({ pool }).ensureSchema();
  await reconcilePublicHooks(pool);
}

// The engine's definition admission is a double. No engine workers are started by this fixture.
const workflowBackend = {
  execute(params, dispatch) {
    return dispatch(params, { nativeFlow: true,
      acceptNativeDefinition: async () => ({ compiledPlanHash: `sha256:${'a'.repeat(64)}` }) });
  },
};

const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const address = server => `http://127.0.0.1:${server.address().port}`;
const close = server => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const secretStore = bao => createWorkspaceSecretStore(createVaultKvClient({ addr: 'http://bao.test',
  token: randomBytes(16).toString('hex'), fetchImpl: bao.fetchImpl }));
async function until(check) {
  const deadline = Date.now() + 5000;
  while (!await check()) {
    assert.ok(Date.now() < deadline, 'Function worker did not reach the expected state within five seconds');
    await delay(10);
  }
}

// Transport authentication and the builder/worker are doubles. Route handlers, build admission,
// uploads, artifact verification, secret authorization and background persistence are production code.
async function functionServer(pool, { objects, bao, inputKey, signingKey }) {
  const vaultStore = secretStore(bao);
  const nativeExecutionKeySource = { getSigningKey: async () => ({ kid: 'restore-test', key: signingKey }) };
  const kube = new Map();
  const request = async (method, path, body) => {
    const match = /\/namespaces\/([^/]+)\/(jobs|configmaps|secrets)(?:\/([^/]+))?$/.exec(path);
    assert.ok(match, `Unexpected build API path: ${path}`);
    const [, namespace, kind, name] = match;
    const key = `${kind}/${namespace}/${name ?? body?.metadata?.name}`;
    if (method === 'POST') {
      assert.ok(!kube.has(key), `Build object already exists: ${key}`);
      const object = structuredClone(body);
      if (kind === 'jobs') object.metadata.uid = randomUUID();
      kube.set(key, object);
      return { status: 201, body: object };
    }
    if (method === 'GET') return { status: kube.has(key) ? 200 : 404, body: kube.get(key) ?? null };
    assert.equal(method, 'DELETE');
    return { status: kube.delete(key) ? 200 : 404, body: null };
  };
  const calls = [];
  const held = [];
  let stopping = false;
  const worker = http.createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const call = JSON.parse(Buffer.concat(chunks).toString());
      calls.push(call);
      if (call.params.hold) await new Promise(resolve => held.push(resolve));
      if (stopping) { res.destroy(); return; }
      const revision = (await pool.query('SELECT record FROM function_revisions WHERE revision_id=$1',
        [call.projection.revision])).rows[0].record;
      const scope = { tenant_id: revision.tenant_id, workspace_id: revision.workspace_id, function_id: revision.function_id };
      let result;
      try {
        const bytes = await fetchPythonComponent(pool, { sub: 'restore-worker', isServiceAccount: true,
          tenantId: scope.tenant_id, workspaceId: scope.workspace_id }, scope, call.projection.artifact_digest,
        { env, clock: componentClock, objects });
        assert.equal(hash(bytes), call.projection.artifact_digest, 'worker reads the verified copied artifact');
        result = workerResult(call, { statusCode: 200, body: { digest: hash(bytes), value: call.params.value ?? null } });
      } catch (error) {
        if (error.code !== 'NoSuchKey') throw error;
        result = { ...workerResult(call), status: 'failure', class: 'non_retryable', result: {
          status: 500, code: 'execution_failed', message: 'Component not loaded',
          detail: { reason: 'artifact_unavailable' }, retryable: false } };
      }
      for (const grant of call.projection.grants.filter(grant => grant.secretRef)) {
        const value = await resolveHostSecret({ credential: call.signed_credential, secret_ref: grant.secretRef.name },
          { pool, vault: vaultStore, keySource: nativeExecutionKeySource, maxLifetimeSeconds: 60 });
        if (!value) result = { ...workerResult(call), status: 'failure', class: 'retryable', result: {
          status: 503, code: 'SECRET_UNAVAILABLE', message: 'Workspace secret is unavailable',
          detail: { reason: 'secret_unavailable' }, retryable: true } };
        else assert.ok(value.value.length >= 8, 'a declared secret must never become an empty value');
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(result));
    } catch (error) {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: error.message }));
    }
  });
  await listen(worker);
  const env = { ...componentEnv, FUNCTIONS_NATIVE_ALPHA_ALLOWLIST: '', FUNCTIONS_SOURCE_BUILD: 'beta',
    FUNCTIONS_SOURCE_BUILD_TESTERS: 'restore-operator', FUNCTIONS_NATIVE_WORKER_SUBJECT: 'restore-worker',
    FUNCTIONS_BUILD_NAMESPACE: 'restore-builds', FUNCTIONS_BUILDER_IMAGE: `registry.example/builder@sha256:${'a'.repeat(64)}`,
    FUNCTIONS_BUILD_UPLOAD_URL_BASE: 'http://127.0.0.1:1', FUNCTION_EGRESS_ENABLED: 'true', PUBLIC_DOMAIN_ROOT: 'console.example.org',
    WEBHOOK_SIGNING_KEY: inputKey, WEBHOOK_SIGNING_KEY_ID: 'restore-input',
    NATIVE_WORKER_URL: address(worker), NATIVE_DISPATCHER_TOKEN_URL: dispatcher.tokenUrl,
    NATIVE_DISPATCHER_CLIENT_ID: dispatcher.clientId, NATIVE_DISPATCHER_SECRET_FILE: dispatcher.clientSecretFile,
    NATIVE_WORKER_AUDIENCE: dispatcher.audience, NATIVE_ADMISSION_AUDIENCE: 'urn:admission',
    NATIVE_OCI_SHIM_AUDIENCE: 'urn:oci-shim', NATIVE_IMAGE_INTAKE_AUDIENCE: 'urn:image-intake',
    NATIVE_IMAGE_ASSEMBLER_AUDIENCE: 'urn:image-assembler', NATIVE_EXECUTION_KEY_ID: 'restore-test',
    NATIVE_EXECUTION_KEY_PATH: '/unused/restore-test', NATIVE_EXECUTION_POOL_PROFILE: 'restore-pool',
    NATIVE_EXECUTION_MAX_LIFETIME_SECONDS: '60' };
  // Artifact-unavailable retry waits advance instantly in this worker protocol fixture.
  const nativeDispatcherOptions = () => {
    let at = Date.now();
    return { now: () => (at += 8000), sleep: async () => {} };
  };
  const base = { pool, env, vaultStore, nativeExecutionKeySource, nativeDispatcherOptions: nativeDispatcherOptions(),
    knativeRuntime: { functionsEnabled: true, status: () => ({ state: 'ready' }), canServeWorkloads: () => true },
    quotaOptions: { resolveEffectiveLimits: async () => ({ max_functions: null }) } };
  const background = createBackgroundRunner({ pool, context: base, leaseMs: 100, retryMs: 10 });
  const builds = createBuildRunner({ pool, env, request, graceMs: 0 });
  const server = http.createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const rawBody = Buffer.concat(chunks);
      const upload = /^\/v1\/internal\/function-builds\/([^/]+)\/result$/.exec(req.url);
      if (upload) return await fnBuildUpload({ pool, env: { ...env, NATIVE_WORKER_URL: '' }, req, rawBody,
        contentType: req.headers['content-type'], params: { buildId: upload[1] },
        pythonAlphaClock: componentClock, pythonComponentObjects: objects, pythonSigningKeyReader: readSigningKey }, res);
      const url = new URL(req.url, address(server));
      const route = routes.find(route => route.method === req.method && route.localHandler in FN_HANDLERS
        && new RegExp(`^${route.path.replace(/\{[^}]+\}/g, '([^/]+)')}$`).test(url.pathname));
      assert.ok(route, `Unknown Function route: ${req.method} ${url.pathname}`);
      const match = new RegExp(`^${route.path.replace(/\{[^}]+\}/g, '([^/]+)')}$`).exec(url.pathname);
      const params = Object.fromEntries([...route.path.matchAll(/\{([^}]+)\}/g)].map((item, index) => [item[1], match[index + 1]]));
      const workspace = req.headers['x-workspace-id'];
      const result = await FN_HANDLERS[route.localHandler]({ ...base, req, params, query: Object.fromEntries(url.searchParams),
        body: rawBody.length ? JSON.parse(rawBody.toString()) : {}, backgroundRunner: background,
        identity: { sub: 'restore-operator', username: 'restore-operator', tenantId: 'restore-tenant',
          actorType: route.localHandler === 'secretSet' ? 'tenant_owner' : 'workspace_admin',
          workspaceId: workspace, workspaceIds: [workspace],
          roles: route.localHandler === 'secretSet' ? ['tenant_owner', 'workspace_owner'] : ['workspace_owner'] } });
      res.writeHead(result.statusCode, { 'content-type': 'application/json', ...result.headers });
      res.end(JSON.stringify(result.body));
    } catch (error) {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: error.message }));
    }
  });
  await listen(server);
  return {
    calls, background, vaultStore,
    async request(workspace, path, { method = 'GET', body, status = 200 } = {}) {
      const response = await fetch(`${address(server)}/v1/functions${path}`, { method,
        headers: { 'content-type': 'application/json', 'x-workspace-id': workspace },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(5000) });
      const value = await response.json();
      assert.equal(response.status, status, JSON.stringify(value));
      return value;
    },
    async build() {
      await builds.tick();
      const jobs = [...kube].filter(([key, job]) => key.startsWith('jobs/') && !job.status);
      assert.ok(jobs.length, 'an HTTP deployment queues a build Job');
      for (const [, job] of jobs) {
        const name = job.metadata.name;
        const build = JSON.parse(kube.get(`configmaps/restore-builds/${name}`).data['request.json']);
        // Synthetic components are deterministic per source, so rebuilding a retained version
        // also checks that rollback selects the original artifact, rather than the newest one.
        const bytes = Buffer.concat([Buffer.from([0, 97, 115, 109, 13, 0, 1, 0]), Buffer.from(build.sourceDigest)]);
        const component = componentFixture(bytes);
        const { allowance } = languageForBuild(build.language);
        const form = new FormData();
        form.append('result.json', new Blob([JSON.stringify({ version: 1, status: 'succeeded',
          sourceDigest: build.sourceDigest, build: component.build,
          manifest: { ...component.manifest, imports: [...allowance.sourceImports, ...allowance.secretsHelperImports],
            grants: [], effectiveConfiguration: {} } })], { type: 'application/json' }), 'result.json');
        form.append('component.wasm', new Blob([bytes]), 'component.wasm');
        const response = await fetch(`${address(server)}/v1/internal/function-builds/bld_${name.replace('fnbuild-', '')}/result`, {
          method: 'POST', headers: { authorization: `Bearer ${kube.get(`secrets/restore-builds/${name}`).stringData.token}` },
          body: form, signal: AbortSignal.timeout(5000) });
        assert.equal(response.status, 200, await response.text());
        job.status = { conditions: [{ type: 'Complete', status: 'True' }] };
      }
      await builds.tick();
    },
    async close() {
      await background.stop();
      stopping = true;
      held.splice(0).forEach(resolve => resolve());
      await background.drain();
      await close(server);
      await close(worker);
    },
  };
}

async function executorServer(pool, now = Date.now) {
  const store = createFlowStore({ pool });
  const executor = createFlowExecutor({ store, now });
  const starts = [];
  // The engine admission and run-status endpoints are doubles; schedule persistence and
  // occurrence selection use the production PostgreSQL runner without starting a timer.
  const runner = createNativeScheduleRunner({ pool, now,
    prepare: async params => ({ body: params }),
    send: async prepared => {
      starts.push(structuredClone(prepared.body));
      return { runId: randomUUID() };
    },
    accept: async () => {}, status: async () => 'Running', cancel: async () => {},
    logger: { error(...args) { assert.fail(JSON.stringify(args)); } },
  });
  const triggers = createFlowTriggerRegistry({ store: createTriggerStore({ pool }),
    nativeScheduleGateway: createNativeScheduleGateway({ pool, runner, now }) });
  executor.setTriggerRegistry(triggers);
  const registry = createConnectionRegistry({ resolveConnection: () => { throw new Error('Unexpected data-plane connection'); } });
  const webhookStarts = [];
  let hookKey = process.env.FLOW_TRIGGER_SECRET_KEY;
  const publicFlowHooks = createPublicFlowHooks({ pool, now, masterKey: () => hookKey,
    // Only the engine boundary is doubled; authentication, input validation, replay and
    // delivery persistence use the production implementation and copied PostgreSQL rows.
    prepare: async params => ({ body: params, workflowId: randomUUID() }),
    send: async prepared => {
      webhookStarts.push(structuredClone(prepared));
      return { runId: randomUUID() };
    },
    accept: async () => {},
  });
  const server = createControlPlaneServer({ registry, flowExecutor: executor, workflowBackend, publicFlowHooks });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    runner, starts, webhookStarts,
    setHookKey(value) { hookKey = value; },
    async webhook(address, secret, delivery, status = 202) {
      const body = '{}';
      const timestamp = String(Math.floor(now() / 1000));
      const response = await fetch(`http://127.0.0.1:${server.address().port}${address}`, {
        method: 'POST', body, headers: { 'content-type': 'application/json',
          'x-falcone-timestamp': timestamp, 'x-falcone-delivery': delivery,
          'x-falcone-signature': createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex') },
        signal: AbortSignal.timeout(5000),
      });
      assert.equal(response.status, status, JSON.stringify(await response.json()));
    },
    async request(workspace, path = '', { method = 'GET', body, status = 200 } = {}) {
      const response = await fetch(`http://127.0.0.1:${server.address().port}/v1/flows/workspaces/${workspace}/flows${path}`, {
        method, headers: { 'content-type': 'application/json', 'x-tenant-id': 'restore-tenant',
          'x-workspace-id': workspace, 'x-auth-subject': 'restore-operator', 'x-actor-roles': 'workspace_admin' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(5000),
      });
      const value = await response.json();
      assert.equal(response.status, status, JSON.stringify(value));
      return value;
    },
    async close() {
      await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      await executor.close();
      await registry.end();
    },
  };
}

test('restore copy: flows and Functions survive a database and artifact bucket copy (a–h)', {
  skip: !databaseUrl && 'RESTORE_COPY_TEST_DATABASE_URL absent; real PostgreSQL and its clients required',
  timeout: 90_000,
}, async t => {
  const admin = new pg.Pool({ connectionString: databaseUrl, max: 1, connectionTimeoutMillis: 5000 });
  const id = randomUUID().replaceAll('-', '');
  const databases = [`restore_source_${id}`, `restore_copy_${id}`, `restore_legacy_${id}`];
  const created = [];
  const pools = [];
  let directory, source, copy, sourceFunctions, copyFunctions;
  const sourceObjects = memoryObjects();
  const copyObjects = memoryObjects();
  const sourceBao = fakeOpenBao();
  const copyBao = fakeOpenBao();
  const copyVault = secretStore(copyBao);
  const inputKey = randomBytes(32).toString('base64url');
  const { privateKey: signingKey } = generateKeyPairSync('ed25519');
  const realFetch = globalThis.fetch;
  // Only service-account token issuance is doubled; both service listeners use real HTTP.
  globalThis.fetch = (url, options) => String(url) === dispatcher.tokenUrl ? Promise.resolve(tokenResponse()) : realFetch(url, options);
  const previousTriggerKey = process.env.FLOW_TRIGGER_SECRET_KEY;
  const triggerKey = randomBytes(32).toString('base64url');
  process.env.FLOW_TRIGGER_SECRET_KEY = triggerKey;
  const connect = name => {
    const connection = new URL(databaseUrl);
    connection.pathname = `/${name}`;
    const pool = new pg.Pool({ connectionString: connection.href, max: 2, connectionTimeoutMillis: 5000 });
    pools.push(pool);
    return { pool, connection };
  };
  try {
    await requireClients(admin);
    // Use a private directory inside the checkout; dump contents are never printed or retained.
    directory = await mkdtemp(join(process.cwd(), '.restore-copy-'));
    for (const database of databases) {
      await admin.query(`CREATE DATABASE "${database}"`);
      created.push(database);
    }
    const original = connect(databases[0]);
    await migrate(original.pool);
    for (const workspace of ['restore-a', 'restore-b']) {
      await original.pool.query(`INSERT INTO workspaces (id,tenant_id,slug,display_name,created_by)
        VALUES ($1,'restore-tenant',$1,$1,'restore-operator')`, [workspace]);
    }
    sourceFunctions = await functionServer(original.pool, { objects: sourceObjects, bao: sourceBao, inputKey, signingKey });
    const functions = [];
    for (const workspace of ['restore-a', 'restore-b']) {
      await sourceFunctions.request(workspace, `/workspaces/${workspace}/secrets`, { method: 'POST', status: 201,
        body: { secretName: 'restore-secret', secretValue: randomBytes(24).toString('hex') } });
      for (const secret of [false, true]) {
        let action, firstDigest;
        for (let version = 1; version <= 2; version++) {
          const deployed = await sourceFunctions.request(workspace, action ? `/actions/${action}` : '/actions', {
            method: action ? 'PATCH' : 'POST', status: 202,
            body: { workspaceId: workspace, actionName: secret ? 'secret-reader' : 'echo',
              source: { inlineCode: `def handle(params):\n    return ${version}\n` },
              execution: { runtime: 'python:3.12', entrypoint: 'handle',
                ...(secret ? { secrets: [{ name: 'restore-secret' }], allowedHosts: ['example.com'] } : {}) } } });
          action = deployed.resourceId;
          assert.ok(action, JSON.stringify(deployed));
          await sourceFunctions.build();
          if (version === 1) {
            const first = await sourceFunctions.request(workspace, `/actions/${action}/invocations`, {
              method: 'POST', status: 202, body: { parameters: { value: 'first-version' } } });
            assert.equal(first.status, 'completed');
            firstDigest = sourceFunctions.calls.at(-1).projection.artifact_digest;
          }
        }
        const finished = await sourceFunctions.request(workspace, `/actions/${action}/invocations`, {
          method: 'POST', status: 202, body: { parameters: { value: `${workspace}-finished` } } });
        assert.equal(finished.status, 'completed', JSON.stringify(finished));
        functions.push({ workspace, action, secret, firstDigest, finished: finished.invocationId });
      }
    }
    for (const fn of functions.filter(fn => !fn.secret)) {
      const call = await sourceFunctions.request(fn.workspace, `/actions/${fn.action}/invocations`, {
        method: 'POST', status: 202, body: { responseMode: 'accepted', parameters: { hold: true, value: 'running' } } });
      fn.running = call.invocationId;
    }
    await sourceFunctions.background.tick();
    await until(() => sourceFunctions.calls.filter(call => call.params.hold).length === 2);
    for (const fn of functions.filter(fn => !fn.secret)) {
      const call = await sourceFunctions.request(fn.workspace, `/actions/${fn.action}/invocations`, {
        method: 'POST', status: 202, body: { responseMode: 'accepted', parameters: { value: `${fn.workspace}-accepted` } } });
      fn.accepted = call.invocationId;
    }
    for (const fn of functions) {
      fn.paths = [`/actions/${fn.action}`, `/actions/${fn.action}/versions`, `/actions/${fn.action}/activations`,
        ...[fn.finished, fn.running, fn.accepted].filter(Boolean).flatMap(id => [
          `/actions/${fn.action}/activations/${id}`, `/actions/${fn.action}/activations/${id}/result`,
        ])];
      fn.snapshots = await Promise.all(fn.paths.map(path => sourceFunctions.request(fn.workspace, path)));
      assert.deepEqual(fn.snapshots[0].execution.allowedHosts, fn.secret ? ['example.com'] : []);
      assert.deepEqual(fn.snapshots[0].execution.secrets.map(ref => ref.name), fn.secret ? ['restore-secret'] : []);
      if (fn.running) assert.equal(fn.snapshots[fn.paths.indexOf(`/actions/${fn.action}/activations/${fn.running}`)].status, 'running');
    }
    const functionLists = await Promise.all(['restore-a', 'restore-b'].map(async workspace => ({ workspace,
      value: await sourceFunctions.request(workspace, `/workspaces/${workspace}/actions`) })));
    for (const list of functionLists) assert.deepEqual(list.value.items.map(fn => fn.resourceId).sort(),
      functions.filter(fn => fn.workspace === list.workspace).map(fn => fn.action).sort());
    const backupTime = Date.parse('2026-12-29T00:00:00Z');
    source = await executorServer(original.pool, () => backupTime);
    const snapshots = [];
    for (const workspace of ['restore-a', 'restore-b']) {
      const definition = { apiVersion: 'v1.0', name: workspace,
        nodes: [{ id: 'wait', type: 'wait', duration: 'PT1M' }] };
      const flow = await source.request(workspace, '', { method: 'POST', status: 201,
        body: { name: workspace, definition } });
      for (let version = 1; version <= 2; version++) {
        await source.request(workspace, `/${flow.flowId}/versions`, { method: 'POST', status: 201 });
      }
      snapshots.push({ workspace, flowId: flow.flowId,
        list: await source.request(workspace),
        detail: await source.request(workspace, `/${flow.flowId}`),
        versions: await source.request(workspace, `/${flow.flowId}/versions`) });
    }
    // Topic provisioning is a prerequisite; all flow resources are created through HTTP.
    for (const workspace of ['restore-a', 'restore-b']) {
      await original.pool.query(`INSERT INTO workspace_topics
        (id,workspace_id,tenant_id,topic_name,physical_topic_name)
        VALUES ($1,$2,'restore-tenant','restore.event',$3)`,
      [randomUUID(), workspace, `evt.restore-tenant.${workspace}.restore.event`]);
    }
    const hooks = [];
    const events = [];
    for (const workspace of ['restore-a', 'restore-b']) {
      for (const kind of ['webhook', 'platform-event']) {
        const trigger = kind === 'webhook' ? { kind, path: 'restore' } : { kind, eventType: 'restore.event' };
        const flow = await source.request(workspace, '', { method: 'POST', status: 201,
          body: { name: kind, definition: { apiVersion: 'v1.0', name: kind,
            nodes: [{ id: 'wait', type: 'wait', duration: 'PT1M' }], triggers: [trigger] } } });
        const published = await source.request(workspace, `/${flow.flowId}/versions`, { method: 'POST', status: 201 });
        if (kind === 'webhook') hooks.push({ workspace, flowId: flow.flowId,
          hook: published.triggers.publicWebhooks[0],
          state: await source.request(workspace, `/${flow.flowId}/webhooks`) });
        else events.push({ workspace, flowId: flow.flowId,
          detail: await source.request(workspace, `/${flow.flowId}`),
          versions: await source.request(workspace, `/${flow.flowId}/versions`) });
      }
    }
    const schedules = [];
    for (const workspace of ['restore-a', 'restore-b']) {
      for (const paused of [false, true]) {
        const flow = await source.request(workspace, '', { method: 'POST', status: 201,
          body: { name: `schedule-${paused}`, definition: { apiVersion: 'v1.0', name: 'Scheduled copy',
            nodes: [{ id: 'wait', type: 'wait', duration: 'PT1M' }],
            triggers: [{ kind: 'cron', schedule: '* * * * *', options: { catchupWindow: '30s', overlap: 'skip' } }] } } });
        await source.request(workspace, `/${flow.flowId}/versions`, { method: 'POST', status: 201 });
        if (paused) await source.request(workspace, `/${flow.flowId}/schedule/pause`, { method: 'POST' });
        schedules.push({ workspace, flowId: flow.flowId, paused,
          state: await source.request(workspace, `/${flow.flowId}/schedule`) });
      }
    }
    // Capture lists after creating all fixtures in each workspace.
    for (const snapshot of snapshots) snapshot.list = await source.request(snapshot.workspace);
    const before = await rows(original.pool);
    const dump = join(directory, 'database.dump');
    await run('pg_dump', ['--format=custom', '--file', dump], {
      env: clientEnvironment(original.connection), timeout: 20_000,
    });
    await t.test('older dumps: repair pre-data before restoring data and post-data', async () => {
      await original.pool.query('ALTER FUNCTION falcone_revision_schema_valid(jsonb,jsonb) RESET ALL');
      const legacyDump = join(directory, 'legacy.dump');
      await run('pg_dump', ['--format=custom', '--file', legacyDump], {
        env: clientEnvironment(original.connection), timeout: 20_000,
      });
      const legacy = connect(databases[2]);
      const restoreSection = section => run('pg_restore', ['--exit-on-error', `--section=${section}`,
        '--dbname', databases[2], legacyDump], { env: clientEnvironment(legacy.connection), timeout: 20_000 });
      await restoreSection('pre-data');
      // ALTER captures the target schema's path without changing the historical function body.
      await legacy.pool.query('SET search_path TO public');
      await legacy.pool.query('ALTER FUNCTION public.falcone_revision_schema_valid(jsonb,jsonb) SET search_path FROM CURRENT');
      await restoreSection('data');
      await restoreSection('post-data');
      assert.deepEqual(await rows(legacy.pool), before, 'older dump recovery retains every application row');
      // Also check schema-local migration installation with an empty caller search path.
      const migration = await readFile('packages/provisioning-orchestrator/src/migrations/126-revision-route-storage.sql', 'utf8');
      const validator = migration.slice(migration.indexOf('CREATE OR REPLACE FUNCTION'), migration.indexOf('END $$;') + 'END $$;'.length);
      await legacy.pool.query('CREATE SCHEMA validator_test');
      await legacy.pool.query('SET search_path TO validator_test, public');
      await legacy.pool.query(validator);
      await legacy.pool.query("SET search_path TO ''");
      assert.equal((await legacy.pool.query(`SELECT validator_test.falcone_revision_schema_valid(
        '{"nested":{"value":"ok"}}'::jsonb,
        '{"properties":{"nested":{"properties":{"value":{"type":"string"}}}}}'::jsonb) AS valid`)).rows[0].valid, true);
    });
    for (const workspace of ['restore-a', 'restore-b']) {
      const saved = await sourceFunctions.vaultStore.readValue('restore-tenant', workspace, 'restore-secret');
      await copyVault.set('restore-tenant', workspace, 'restore-secret', saved.value);
      await sourceFunctions.vaultStore.delete('restore-tenant', workspace, 'restore-secret');
    }
    await sourceFunctions.close(); sourceFunctions = null;
    await source.close(); source = null;
    await original.pool.end(); pools.splice(pools.indexOf(original.pool), 1);
    const restored = connect(databases[1]);
    await run('pg_restore', ['--exit-on-error', '--dbname', databases[1], dump], {
      env: clientEnvironment(restored.connection), timeout: 20_000,
    });
    await t.test('h: startup migrations preserve every restored row before runners start', async () => {
      assert.deepEqual(await rows(restored.pool), before, 'dump and restore retain every application row');
      await migrate(restored.pool);
      assert.deepEqual(await rows(restored.pool), before, 'startup schemas retain rows before any runners start');
    });
    // Copy bytes, never share the original bucket or OpenBao maps with the restored services.
    for (const [key, bytes] of sourceObjects.entries) {
      await copyObjects.put(key, bytes);
      assert.equal(hash(await copyObjects.get(key)), hash(bytes), `copied object digest: ${key}`);
    }
    sourceObjects.entries.clear();
    copyFunctions = await functionServer(restored.pool, { objects: copyObjects, bao: copyBao, inputKey, signingKey });
    let copyTime = backupTime;
    copy = await executorServer(restored.pool, () => copyTime);
    await t.test('a: API state and workspace isolation survive restore', async () => {
      for (const list of functionLists) {
        assert.deepEqual(await copyFunctions.request(list.workspace, `/workspaces/${list.workspace}/actions`), list.value);
      }
      for (const fn of functions) {
        for (let index = 0; index < fn.paths.length; index++) {
          assert.deepEqual(await copyFunctions.request(fn.workspace, fn.paths[index]), fn.snapshots[index], `a: ${fn.paths[index]}`);
          const otherWorkspace = fn.workspace === 'restore-a' ? 'restore-b' : 'restore-a';
          await copyFunctions.request(otherWorkspace, fn.paths[index], { status: 404 });
        }
      }
      for (const snapshot of snapshots) {
        assert.deepEqual(await copy.request(snapshot.workspace), snapshot.list);
        assert.deepEqual(await copy.request(snapshot.workspace, `/${snapshot.flowId}`), snapshot.detail);
        assert.deepEqual(await copy.request(snapshot.workspace, `/${snapshot.flowId}/versions`), snapshot.versions);
        const other = snapshots.find(item => item.workspace !== snapshot.workspace);
        await copy.request(snapshot.workspace, `/${other.flowId}`, { status: 404 });
      }
      for (const schedule of schedules) {
        assert.deepEqual(await copy.request(schedule.workspace, `/${schedule.flowId}/schedule`), schedule.state);
      }
      for (const event of events) {
        assert.deepEqual(await copy.request(event.workspace, `/${event.flowId}`), event.detail);
        assert.deepEqual(await copy.request(event.workspace, `/${event.flowId}/versions`), event.versions);
        const other = events.find(item => item.workspace !== event.workspace);
        await copy.request(event.workspace, `/${other.flowId}`, { status: 404 });
      }
      for (const hook of hooks) {
        assert.deepEqual(await copy.request(hook.workspace, `/${hook.flowId}/webhooks`), hook.state);
        const other = hooks.find(item => item.workspace !== hook.workspace);
        assert.deepEqual(await copy.request(hook.workspace, `/${other.flowId}/webhooks`), { items: [] });
      }
    });
    await t.test('d: accepted calls send once and running calls become result_unknown', async () => {
      // No runner was started during migration or API comparisons. Expired sent claims recover once.
      await delay(120);
      await copyFunctions.background.drain();
      await copyFunctions.background.drain();
      for (const fn of functions.filter(fn => !fn.secret)) {
        const state = id => copyFunctions.request(fn.workspace, `/actions/${fn.action}/activations/${id}`);
        assert.equal((await state(fn.accepted)).status, 'completed', 'd: copied accepted input is decrypted and sent');
        assert.equal((await state(fn.running)).status, 'result_unknown', 'd: sent calls have an unknown result after recovery');
        assert.equal(copyFunctions.calls.filter(call => call.activation_id === fn.accepted).length, 1);
        assert.equal(copyFunctions.calls.filter(call => call.activation_id === fn.running).length, 0);
      }
    });
    await t.test('b: copied artifacts are verified and missing files affect only their Function', async () => {
      for (const fn of functions) {
        const invoked = await copyFunctions.request(fn.workspace, `/actions/${fn.action}/invocations`, {
          method: 'POST', status: 202, body: { parameters: { value: 'copied-artifact' } } });
        assert.equal(invoked.status, 'completed', 'b: restored Function invokes with a copied artifact');
        const result = await copyFunctions.request(fn.workspace, `/actions/${fn.action}/activations/${invoked.invocationId}/result`);
        assert.ok(JSON.stringify(result).includes('sha256:'), 'b: result identifies the verified artifact');
      }
      // Remove only one Function's artifacts; every other Function still runs from the copied bucket.
      const missing = functions[0];
      const removed = [...copyObjects.entries].filter(([key]) => key.includes(`/${Buffer.from(missing.action).toString('hex')}/`));
      assert.ok(removed.length);
      for (const [key] of removed) copyObjects.entries.delete(key);
      const unavailable = await copyFunctions.request(missing.workspace, `/actions/${missing.action}/invocations`, {
        method: 'POST', status: 503, body: { parameters: {} } });
      assert.equal(unavailable.code, 'REVISION_STARTING');
      assert.equal(unavailable.detail.reason, 'artifact_unavailable');
      for (const fn of functions.filter(fn => fn !== missing)) {
        const result = await copyFunctions.request(fn.workspace, `/actions/${fn.action}/invocations`, {
          method: 'POST', status: 202, body: { parameters: {} } });
        assert.equal(result.status, 'completed', 'b: missing artifacts are isolated to their Function');
      }
      for (const [key, bytes] of removed) await copyObjects.put(key, bytes);
    });
    await t.test('c: rollback to the first Function version runs its original artifact', async () => {
      for (const fn of functions.filter(fn => !fn.secret)) {
        const versions = await copyFunctions.request(fn.workspace, `/actions/${fn.action}/versions`);
        const first = versions.items.find(version => version.versionNumber === 1);
        assert.ok(first?.rollbackEligible, JSON.stringify(versions));
        await copyFunctions.request(fn.workspace, `/actions/${fn.action}/rollback`, {
          method: 'POST', status: 202, body: { versionId: first.versionId } });
        await copyFunctions.build();
        const versionsAfter = await copyFunctions.request(fn.workspace, `/actions/${fn.action}/versions`);
        const active = versionsAfter.items.find(version => version.status === 'active');
        assert.equal(active.source.inlineCode, first.source.inlineCode, 'c: rollback restores the first version source');
        const result = await copyFunctions.request(fn.workspace, `/actions/${fn.action}/invocations`, {
          method: 'POST', status: 202, body: { parameters: { value: 'rolled-back' } } });
        assert.equal(result.status, 'completed', 'c: the rolled-back Function runs');
        assert.equal(copyFunctions.calls.at(-1).projection.artifact_digest, fn.firstDigest,
          'c: rebuilding the first version uses its original artifact digest');
      }
    });
    await t.test('g: missing workspace secrets fail explicitly', async () => {
      // Destroy the copy's secret data directly, as a backup missing its external secret store.
      for (const workspace of ['restore-a', 'restore-b']) await copyVault.delete('restore-tenant', workspace, 'restore-secret');
      for (const fn of functions.filter(fn => fn.secret)) {
        const result = await copyFunctions.request(fn.workspace, `/actions/${fn.action}/invocations`, {
          method: 'POST', status: 503, body: { parameters: {} } });
        assert.equal(result.code, 'SECRET_UNAVAILABLE', 'g: no empty replacement for a missing workspace secret');
      }
    });
    await t.test('f: copied webhook signatures authenticate and deduplicate deliveries', async () => {
      for (const hook of hooks) {
        const count = copy.webhookStarts.length;
        copy.setHookKey(randomBytes(32).toString('base64url'));
        await copy.webhook(hook.hook.address, hook.hook.secret, 'wrong-key', 401);
        assert.equal(copy.webhookStarts.length, count, 'a different key cannot start work');
        copy.setHookKey(triggerKey);
        await copy.webhook(hook.hook.address, hook.hook.secret, 'restored-key');
        await copy.webhook(hook.hook.address, hook.hook.secret, 'restored-key');
        assert.equal(copy.webhookStarts.length, count + 1, 'a copied address and signing key admit one delivery');
        assert.equal(copy.webhookStarts.at(-1).body.identity.workspaceId, hook.workspace);
      }
    });
    await t.test('e: schedule catch-up is bounded and paused schedules start nothing', async () => {
      // Five minutes passed while stopped. Only the latest instant is within 30 seconds.
      copyTime += 5 * 60_000 + 20_000;
      await copy.runner.tick();
      await copy.runner.tick();
      assert.equal(copy.starts.length, 2, 'one recovered start per active workspace schedule');
      assert.equal(new Set(copy.starts.map(start => start.idempotencyKey)).size, 2);
      for (const start of copy.starts) {
        assert.ok(schedules.some(schedule => !schedule.paused && schedule.flowId === start.flowId));
        assert.match(start.idempotencyKey, /2026-12-29T00:05:00.000Z$/);
        assert.equal(start.startBefore, '2026-12-29T00:05:30.000Z');
      }
      const occurrences = (await restored.pool.query('SELECT * FROM flow_schedule_occurrences')).rows;
      assert.equal(occurrences.filter(row => row.result === 'started').length, 2);
      assert.equal(occurrences.filter(row => row.result === 'missed').length, 8);
      assert.ok(occurrences.every(row => schedules.some(schedule => !schedule.paused && schedule.flowId === row.flow_id)));
    });
    t.diagnostic('Doubles: engine definition/start/status, HTTP identity, builder Jobs and synthetic components, Function worker protocol, token issuance, object storage and OpenBao. Real: PostgreSQL dump/restore and startup migrations, HTTP domain handlers, build uploads, artifact digest checks, secret authorization, background dispatch/recovery, schedule selection, webhook authentication and replay persistence.');
  } finally {
    try {
      await copyFunctions?.close();
      await sourceFunctions?.close();
      await copy?.close();
      await source?.close();
    } finally {
      await Promise.all(pools.map(pool => pool.end()));
      for (const database of created.reverse()) await admin.query(`DROP DATABASE "${database}" WITH (FORCE)`);
      await admin.end();
      if (previousTriggerKey === undefined) delete process.env.FLOW_TRIGGER_SECRET_KEY;
      else process.env.FLOW_TRIGGER_SECRET_KEY = previousTriggerKey;
      globalThis.fetch = realFetch;
      if (directory) await rm(directory, { recursive: true, force: true });
    }
  }
});
