import { renderMetrics } from '../../metrics-registry.mjs';
// Issue #2435: a call with responseMode "accepted" runs in the background. A real PostgreSQL, two
// control planes (each with its own pool) and a worker double. A control plane "stops" when its
// database connections fail from a chosen statement on: it writes nothing more and its claims run out.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import pg from 'pg';
import { FN_HANDLERS } from '../../fn-handlers.mjs';
import * as store from '../../tenant-store.mjs';
import { createBackgroundRunner } from '../../function-background.mjs';
import { buildFunctionOwnershipLabels, invokeKnative, probeKnativeRevision } from '../../function-executor.mjs';
import { selectComponents } from '../../functions-api/revisions/component-list.mjs';
import { forwardMigration } from '../../governance-schema.mjs';
import { createRevisions } from '../../functions-api/revisions/index.mjs';
import { createActiveRevisionBinding } from '../../functions-api/revisions/active-binding.mjs';
import { createRuntimeCleanupRepository } from '../../runtime-cleanup-repository.mjs';
import { installInvocationFixture, invocationFixture } from '../../../../tests/helpers/function-invocation-fixture.mjs';
import { workerEngineRefusal, workerResult, tokenResponse, identity as dispatcher } from '../../../../tests/support/native-dispatch-fixture.mjs';

const read = path => readFileSync(new URL(path, new URL('../../../../', import.meta.url)), 'utf8');
const record = JSON.parse(read('docs/contracts/serverless/revision-record/fixtures.v2.json')).valid['wasm-catalog'];
const MARKER = 'marker-Qm7xT2-input';
const EVIDENCE = Buffer.from(JSON.stringify({ componentSize: 10 }));
const { privateKey } = generateKeyPairSync('ed25519');
const nativeExecutionKeySource = { getSigningKey: async () => ({ kid: 'test-key', key: privateKey }) };
const knativeRuntime = { functionsEnabled: true, status: () => ({}), canServeWorkloads: () => true };
const ENV = {
  FUNCTIONS_NATIVE_ALPHA: 'true', FUNCTIONS_INSTALLATION_SCOPE: 'non-production', FUNCTIONS_NATIVE_ALPHA_ALLOWLIST: 'fn_a,fn_b,fn_other',
  WEBHOOK_SIGNING_KEY: randomUUID(), WEBHOOK_SIGNING_KEY_ID: 'test', NATIVE_WORKER_URL: 'http://worker/execute',
  NATIVE_DISPATCHER_TOKEN_URL: dispatcher.tokenUrl, NATIVE_DISPATCHER_CLIENT_ID: dispatcher.clientId,
  NATIVE_DISPATCHER_SECRET_FILE: dispatcher.clientSecretFile, NATIVE_WORKER_AUDIENCE: dispatcher.audience,
  NATIVE_ADMISSION_AUDIENCE: 'urn:admission', NATIVE_OCI_SHIM_AUDIENCE: 'urn:oci-shim',
  NATIVE_IMAGE_INTAKE_AUDIENCE: 'urn:image-intake', NATIVE_IMAGE_ASSEMBLER_AUDIENCE: 'urn:image-assembler',
  NATIVE_EXECUTION_KEY_ID: 'test-key', NATIVE_EXECUTION_KEY_PATH: '/unused/test-key',
  NATIVE_EXECUTION_POOL_PROFILE: 'test-pool', NATIVE_EXECUTION_MAX_LIFETIME_SECONDS: '60',
};
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
// The dispatcher's own 30-second wait for a free worker passes at once.
const nativeDispatcherOptions = () => {
  let at = Date.now();
  return { now: () => (at += 8000), sleep: async () => {} };
};

// fn_a and fn_b are in workspace w1, fn_other in w2 of the same tenant.
const FUNCTIONS = [['fn_a', 't1', 'w1'], ['fn_b', 't1', 'w1'], ['fn_other', 't1', 'w2']];

async function publish(pool, id, tenant, workspace, fuel = 1000, engine = '1') {
  const inputs = { ...record, engine_version: engine, profile: 'python', base: { ...record.base, id: 'standard@1.0.0' } };
  for (const key of ['revision_id', 'tenant_id', 'workspace_id', 'function_id']) delete inputs[key];
  const manifest = { manifestVersion: '1', artifactDigest: record.artifact_digest,
    languageProfile: { name: inputs.profile, version: '1' }, engineVersion: engine, wasiVersion: 'p2', interfaceVersion: '0.2.0',
    imports: [], grants: [], budgets: { fuel, memoryBytes: 65536, timeoutMs: 1000, maxHostCalls: 10 },
    effectiveConfiguration: {}, provenance: { ref: 'artifact://provenance', digest: `sha256:${createHash('sha256').update(EVIDENCE).digest('hex')}` },
    sbom: { ref: 'artifact://sbom', digest: record.artifact_digest } };
  const scope = { tenant_id: tenant, workspace_id: workspace, function_id: id };
  const revision = await createRevisions(pool).deploy(scope, inputs, manifest);
  const generation = (await pool.query(`SELECT COALESCE(max(generation),0)::int AS g FROM function_route_generations
    WHERE tenant_id=$1 AND workspace_id=$2 AND function_id=$3`, [tenant, workspace, id])).rows[0].g;
  await createActiveRevisionBinding(pool).record(scope, revision.revision_id, { expected_generation: generation });
  return revision.revision_id;
}

async function select(pool, id, tenant, workspace, backend) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('app.tenant_id',$1,true),set_config('app.workspace_id',$2,true)", [tenant, workspace]);
    await client.query(`INSERT INTO function_backend_selections (tenant_id,workspace_id,resource_id,backend,target_mode,generation,actor)
      VALUES ($1,$2,$3,$4,'wasm',1,'test') ON CONFLICT (tenant_id,workspace_id,resource_id)
      DO UPDATE SET backend=EXCLUDED.backend, generation=function_backend_selections.generation+1`, [tenant, workspace, id, backend]);
    await client.query('COMMIT');
  } finally { client.release(); }
}

function scenario(name, run) {
  test(name, { skip: !process.env.DATABASE_URL && 'PostgreSQL unavailable' }, async t => {
    const admin = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await admin.connect();
    const database = `function_background_${randomUUID().replaceAll('-', '')}`;
    const url = new URL(process.env.DATABASE_URL);
    url.pathname = `/${database}`;
    const pools = [];
    const runners = [];
    const closed = [];
    const newPool = () => {
      const pool = new pg.Pool({ connectionString: url.href, max: 8 });
      pool.on('connect', client => closed.push(new Promise(resolve => client.once('end', resolve))));
      pools.push(pool);
      return pool;
    };
    // The worker double: records every call it receives and answers as the test says.
    const worker = { calls: [], answer: request => Response.json(workerResult(request, { statusCode: 200, body: { echo: request.params.value } })) };
    const realFetch = globalThis.fetch;
    try {
      await admin.query(`CREATE DATABASE ${database}`);
      const pool = newPool();
      await store.ensureSchema(pool);
      for (const migration of ['124-http-idempotency', '126-revision-route-storage', '127-revision-runtime-manifest']) {
        await pool.query(forwardMigration(read(`packages/provisioning-orchestrator/src/migrations/${migration}.sql`)));
      }
      await pool.query(`INSERT INTO workspaces (id,tenant_id,slug,display_name,created_by)
        VALUES ('w1','t1','w1','w1','test'), ('w2','t1','w2','w2','test'), ('w3','t2','w3','w3','test')`);
      const revisions = {};
      for (const [id, tenant, workspace] of FUNCTIONS) {
        await pool.query(`INSERT INTO fn_actions (resource_id,workspace_id,tenant_id,action_name,source_code,runtime)
          VALUES ($1,$2,$3,$1,'source','python:3.12')`, [id, workspace, tenant]);
        revisions[id] = await publish(pool, id, tenant, workspace);
        await select(pool, id, tenant, workspace, 'native');
      }
      globalThis.fetch = async (target, options) => {
        if (String(target) === dispatcher.tokenUrl) { await worker.onToken?.(); return tokenResponse(); }
        if (String(target) !== 'http://worker/execute') return realFetch(target, options);
        const request = JSON.parse(options.body);
        worker.calls.push(request);
        return worker.answer(request);
      };
      const context = (overrides = {}) => ({ pool, env: ENV, knativeRuntime, nativeExecutionKeySource,
        identity: { sub: 'u1', tenantId: 't1', roles: ['workspace_owner'], workspaceIds: ['w1', 'w2'] },
        req: { headers: overrides.key ? { 'idempotency-key': overrides.key } : {} }, ...overrides });
      const invoke = (actionId, parameters = { value: 'x' }, { body, ...overrides } = {}) => FN_HANDLERS.fnInvoke(context({
        params: { actionId }, body: body ?? { parameters, responseMode: 'accepted' }, ...overrides }));
      const accept = async (...args) => {
        const answer = await invoke(...args);
        assert.equal(answer.statusCode, 202, JSON.stringify(answer.body));
        return answer.body.invocationId;
      };
      const get = async (handler, actionId, activationId, overrides = {}) => FN_HANDLERS[handler](context({
        params: { actionId, activationId }, ...overrides }));
      const state = async (actionId, activationId) => {
        const answer = await get('fnActivation', actionId, activationId);
        assert.equal(answer.statusCode, 200, JSON.stringify(answer.body));
        return answer.body;
      };
      const controlPlane = ({ context: seams, ...options } = {}) => {
        const own = newPool();
        const runner = createBackgroundRunner({ pool: own, leaseMs: 300, retryMs: 20,
          context: { env: ENV, knativeRuntime, nativeExecutionKeySource, nativeDispatcherOptions: nativeDispatcherOptions(), ...seams },
          ...options });
        runners.push(runner);
        return { runner, pool: own };
      };
      // From the first statement that matches, nothing of this control plane reaches the database.
      const stopAt = (own, matches) => {
        let stopped = false;
        const guard = (query, self) => (sql, ...rest) => {
          stopped ||= matches(String(sql));
          return stopped ? Promise.reject(new Error('control plane stopped')) : query.call(self, sql, ...rest);
        };
        const connect = own.connect.bind(own);
        own.query = guard(own.query, own);
        own.connect = async callback => {
          // pool.query() takes its client through the callback form.
          if (callback) return connect(callback);
          const client = await connect();
          // A dead process's connections close, so what it had open rolls back.
          return { query: guard(client.query, client), release: broken => client.release(stopped || broken) };
        };
      };
      const open = async () => (await pool.query('SELECT * FROM function_background_calls WHERE closed_at IS NULL')).rows;
      // Everything the database holds about calls, to search for the input.
      const stored = async () => {
        const client = await pool.connect();
        try {
          let text = '';
          for (const workspace of ['w1', 'w2']) {
            await client.query('BEGIN');
            await client.query("SELECT set_config('app.tenant_id','t1',true),set_config('app.workspace_id',$1,true)", [workspace]);
            for (const table of ['fn_activations', 'activation_dedup', 'activation_outbox']) {
              text += JSON.stringify((await client.query(`SELECT * FROM ${table}`)).rows);
            }
            await client.query('COMMIT');
          }
          const rows = (await client.query('SELECT * FROM function_background_calls')).rows;
          return text + rows.map(row => JSON.stringify(row) + (row.input_sealed?.toString('latin1') ?? '')).join('');
        } finally { client.release(); }
      };
      await run({ t, pool, worker, context, invoke, accept, get, state, controlPlane, stopAt, open, stored, revisions });
    } finally {
      await Promise.all(runners.map(runner => runner.stop()));
      globalThis.fetch = realFetch;
      await Promise.all(pools.map(pool => pool.end()));
      await Promise.all(closed);
      await admin.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
      await admin.end();
    }
  });
}

scenario('an accepted call is written first, sent once by one of two control planes and followed to its end', async h => {
  const input = { value: MARKER, long: 'y'.repeat(100_000) };
  const answer = await h.invoke('fn_a', input);
  assert.equal(answer.statusCode, 202);
  assert.equal(answer.body.status, 'accepted');
  assert.match(answer.body.invocationId, /^act_[0-9a-f]{8}-[0-9a-f]{3}$/);
  const id = answer.body.invocationId;
  assert.equal(h.worker.calls.length, 0);
  assert.equal((await h.state('fn_a', id)).status, 'accepted');
  assert.equal((await h.get('fnActivationResult', 'fn_a', id)).body.status, 'pending');
  assert.deepEqual((await h.get('fnActivationLogs', 'fn_a', id)).body.lines, []);
  assert.ok(!(await h.stored()).includes(MARKER), 'the waiting input is encrypted');

  let release;
  const held = new Promise(resolve => { release = resolve; });
  const echo = h.worker.answer;
  h.worker.answer = async request => { await held; return echo(request); };
  const [first, second] = [h.controlPlane(), h.controlPlane()];
  const draining = Promise.all([first.runner.drain(), second.runner.drain()]);
  while (!h.worker.calls.length) await sleep(10);
  assert.equal((await h.state('fn_a', id)).status, 'running');
  release();
  await draining;

  assert.equal(h.worker.calls.length, 1);
  assert.equal(h.worker.calls[0].params.value, MARKER);
  assert.equal(h.worker.calls[0].params.long.length, 100_000, 'the input is not shortened');
  const done = await h.state('fn_a', id);
  assert.equal(done.status, 'completed');
  assert.equal(done.caller.id, 'u1');
  assert.ok(done.finishedAt);
  assert.deepEqual((await h.get('fnActivationResult', 'fn_a', id)).body.result, { echo: MARKER });
  assert.deepEqual(await h.open(), [], 'the input is gone when the call ends');
});

scenario('many calls and two control planes: every call ends and none is sent twice', async h => {
  const ids = [];
  for (let n = 0; n < 12; n++) ids.push(await h.accept(n % 3 === 2 ? 'fn_other' : 'fn_a', { value: n }));
  const planes = [h.controlPlane(), h.controlPlane()];
  for (let pass = 0; pass < 20 && (await h.open()).length; pass++) await Promise.all(planes.map(plane => plane.runner.drain()));
  assert.equal(h.worker.calls.length, 12);
  assert.equal(new Set(h.worker.calls.map(call => call.activation_id)).size, 12);
  assert.deepEqual(new Set(h.worker.calls.map(call => call.activation_id)), new Set(ids));
});

scenario('wait_for_result and a request without responseMode answer as before', async h => {
  for (const body of [{ parameters: { value: 1 }, responseMode: 'wait_for_result' }, { parameters: { value: 1 } }]) {
    const answer = await h.invoke('fn_a', null, { body });
    assert.equal(answer.statusCode, 202);
    assert.equal(answer.body.status, 'completed');
    assert.equal((await h.state('fn_a', answer.body.invocationId)).status, 'succeeded');
  }
  assert.equal(h.worker.calls.length, 2);
  assert.deepEqual(await h.open(), []);
});

scenario('a failed database write gives no 202 and no invocationId', async h => {
  await h.pool.query(`CREATE FUNCTION refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'no'; END $$;
    CREATE TRIGGER refuse BEFORE INSERT ON function_background_calls FOR EACH ROW EXECUTE FUNCTION refuse()`);
  const answer = await h.invoke('fn_a');
  assert.equal(answer.statusCode, 503);
  assert.equal(answer.body.code, 'INVOCATION_NOT_RECORDED');
  assert.equal(answer.body.invocationId, undefined);
  assert.ok(!(await h.stored()).includes('act_'), 'nothing of the call was kept');
});

scenario('a stop before sending: the restarted control plane sends the call once', async h => {
  const id = await h.accept('fn_a');
  const first = h.controlPlane();
  h.stopAt(first.pool, sql => sql.includes('SET sent_at=clock_timestamp()'));
  await first.runner.drain();
  assert.equal(h.worker.calls.length, 0);
  await sleep(350);
  await h.controlPlane().runner.drain();
  assert.equal(h.worker.calls.length, 1);
  assert.equal((await h.state('fn_a', id)).status, 'completed');
});

scenario('a stop after sending: the call ends as result unknown and is not sent again', async h => {
  const id = await h.accept('fn_a');
  const first = h.controlPlane();
  let release;
  const held = new Promise(resolve => { release = resolve; });
  const echo = h.worker.answer;
  h.worker.answer = async request => { await held; return echo(request); };
  const lost = first.runner.drain();
  while (!h.worker.calls.length) await sleep(10);
  h.stopAt(first.pool, () => true);
  await sleep(350);
  const second = h.controlPlane();
  await second.runner.drain();
  await second.runner.drain();
  const ended = await h.state('fn_a', id);
  assert.equal(ended.status, 'result_unknown');
  assert.equal(ended.error.type, 'RESULT_UNKNOWN');
  release();
  await lost;
  assert.equal(h.worker.calls.length, 1);
  assert.equal((await h.state('fn_a', id)).status, 'result_unknown');
});

scenario('a stop after the answer and before recording it: result unknown, sent once', async h => {
  const id = await h.accept('fn_a');
  const first = h.controlPlane();
  h.stopAt(first.pool, sql => sql.startsWith('UPDATE fn_activations SET status=$2'));
  await first.runner.drain();
  assert.equal(h.worker.calls.length, 1);
  assert.equal((await h.state('fn_a', id)).status, 'running');
  await sleep(350);
  await h.controlPlane().runner.drain();
  assert.equal((await h.state('fn_a', id)).status, 'result_unknown');
  assert.equal(h.worker.calls.length, 1);
});

scenario('a worker connection that ends without an answer is result unknown', async h => {
  const id = await h.accept('fn_a');
  h.worker.answer = () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } }); };
  await h.controlPlane().runner.drain();
  assert.equal((await h.state('fn_a', id)).status, 'result_unknown');
  assert.equal(h.worker.calls.length, 1);
});

for (const [code, spoil] of [['INVALID_WORKER_RESULT', () => ({ type: 'result' })],
  ['WORKER_IDENTITY_MISMATCH', request => ({ ...workerResult(request), attempt_id: randomUUID() })]]) {
  scenario(`a sent call answered with ${code} is result unknown and is not sent again`, async h => {
    h.worker.answer = request => Response.json(spoil(request));
    const id = await h.accept('fn_a');
    const { runner } = h.controlPlane();
    await runner.drain();
    await runner.drain();
    assert.equal((await h.state('fn_a', id)).status, 'result_unknown');
    assert.equal(h.worker.calls.length, 1);
    // A waiting caller is told what was wrong with the answer, as before.
    const waited = await h.invoke('fn_a', {}, { body: { parameters: {}, responseMode: 'wait_for_result' } });
    assert.equal(waited.body.status, 'failed', JSON.stringify(waited.body));
    assert.equal((await h.state('fn_a', waited.body.invocationId)).error.type, code);
  });
}

scenario('a Knative answer cut off inside its body is result unknown and is not sent again', async h => {
  installInvocationFixture(h.t, invocationFixture());
  const cluster = await knativeFunction(h);
  await cluster.deploy('one');
  let received = 0;
  const server = http.createServer((req, res) => {
    received++;
    req.resume().on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': 100 });
      res.write('{"status":', () => res.socket.destroy());
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const request = http.request;
  // The real sender, pointed at this server instead of the Revision's cluster address.
  http.request = (options, ...rest) => request.call(http, { ...options, host: '127.0.0.1', port: server.address().port }, ...rest);
  try {
    const id = await cluster.accept();
    const { runner } = h.controlPlane({ context: { functionKubernetesRequest: cluster.request,
      probeKnativeRevision: cluster.probe, invokeKnative: (host, params, options) => invokeKnative(host, params, { ...options, timeoutMs: 2000 }) } });
    await runner.drain();
    await runner.drain();
    assert.equal((await h.state('fn_a', id)).status, 'result_unknown');
    assert.equal(received, 1);
  } finally {
    http.request = request;
    server.closeAllConnections();
    server.close();
  }
});

scenario('a Kubernetes read that never answers ends the wait as not started', async h => {
  const cluster = await knativeFunction(h);
  await cluster.deploy('one');
  const id = await cluster.accept();
  await age(h, id, 599.8);
  const signals = [];
  await h.controlPlane({ context: { functionKubernetesRequest: (method, path, body, { signal } = {}) => {
    signals.push(signal);
    return new Promise(() => {});
  }, probeKnativeRevision: cluster.probe, invokeKnative: () => assert.fail('never sent') } }).runner.drain();
  const ended = await h.state('fn_a', id);
  assert.equal(ended.status, 'not_started');
  assert.equal(ended.error.type, 'VERSION_START_TIMEOUT');
  assert.ok(signals.length && signals.every(signal => signal.aborted), 'each stalled request was cancelled');
  assert.deepEqual(await h.open(), []);
});

const callMetrics = () => {
  const text = renderMetrics();
  const value = name => Number(text.match(new RegExp(`^${name} (\\d+)`, 'm'))?.[1] ?? 0);
  return [value('falcone_function_calls_ended_total\\{result="success"\\}'),
    value('falcone_function_calls_ended_total\\{result="refused"\\}'),
    value('falcone_function_pool_full_total'), value('falcone_function_call_duration_seconds_count')];
};

const busy = () => Response.json({ status: 503, code: 'busy', message: 'The worker has no free execution capacity.',
  detail: { reason: 'at_capacity' }, retryable: true }, { status: 503 });

scenario('the full pool: the call waits, runs when there is room, and ends as not started after ten minutes', async h => {
  const before = callMetrics();
  const echo = h.worker.answer;
  h.worker.answer = busy;
  const id = await h.accept('fn_a');
  const later = await h.accept('fn_b');
  const { runner } = h.controlPlane({ maxPerWorkspace: 1 });
  await runner.drain();
  assert.equal((await h.state('fn_a', id)).status, 'accepted');
  for (let round = 0; round < 4; round++) { await sleep(40); await runner.drain(); }
  assert.deepEqual(callMetrics(), before);
  assert.ok(h.worker.calls.every(call => call.activation_id === id), 'a later call does not overtake');
  h.worker.answer = echo;
  await sleep(40);
  await runner.drain();
  assert.equal((await h.state('fn_a', id)).status, 'completed');
  await runner.drain();
  assert.equal((await h.state('fn_b', later)).status, 'completed');

  assert.deepEqual(callMetrics(), before.map((n, i) => n + ([0, 3].includes(i) ? 2 : 0)));
  h.worker.answer = busy;
  const late = await h.accept('fn_a');
  await runner.drain();
  await h.pool.query("UPDATE function_background_calls SET accepted_at=accepted_at - interval '10 minutes'");
  const sent = h.worker.calls.length;
  await runner.drain();
  const ended = await h.state('fn_a', late);
  assert.equal(ended.status, 'not_started');
  assert.match(ended.error.message, /no free capacity within 10 minutes/);
  assert.equal(h.worker.calls.length, sent);
  assert.deepEqual(await h.open(), []);
  assert.deepEqual(callMetrics(), before.map((n, i) => n + [2, 1, 1, 3][i]));
});

scenario('a version that is starting is waited for', async h => {
  const before = callMetrics();
  const echo = h.worker.answer;
  h.worker.answer = request => Response.json({ ...workerResult(request), status: 'failure', class: 'non_retryable',
    result: { status: 500, code: 'execution_failed', message: 'Component not loaded',
      detail: { reason: 'artifact_unavailable' }, retryable: false } });
  const id = await h.accept('fn_a');
  const { runner } = h.controlPlane();
  await runner.drain();
  assert.equal((await h.state('fn_a', id)).status, 'accepted');
  assert.deepEqual(callMetrics(), before);
  h.worker.answer = echo;
  await sleep(40);
  await runner.drain();
  assert.equal((await h.state('fn_a', id)).status, 'completed');
});

scenario('a full queue in one workspace answers 429 and does not delay another', async h => {
  const echo = h.worker.answer;
  for (let n = 0; n < 6; n++) await h.accept('fn_a', { value: n });
  const refused = await h.invoke('fn_a', {}, { maxWaitingCalls: 6 });
  assert.equal(refused.statusCode, 429);
  assert.equal(refused.headers['Retry-After'], '30');
  const other = await h.accept('fn_other', { value: 'other' }, { maxWaitingCalls: 6 });

  let release;
  const held = new Promise(resolve => { release = resolve; });
  h.worker.answer = async request => { if (request.workspace === 'w1') await held; return echo(request); };
  // Two slots, one per workspace: w1 is stuck, w2 runs although it was accepted last.
  const { runner } = h.controlPlane({ maxInFlight: 2, maxPerWorkspace: 1 });
  await runner.tick();
  for (let n = 0; n < 200 && (await h.state('fn_other', other)).status !== 'completed'; n++) await sleep(10);
  assert.equal((await h.state('fn_other', other)).status, 'completed');
  assert.equal(h.worker.calls.filter(call => call.workspace === 'w1').length, 1);
  release();
  await runner.drain();
});

scenario('the limit is 1000 waiting calls per workspace', async h => {
  await h.pool.query(`INSERT INTO function_background_calls (activation_id, tenant_id, workspace_id, function_id)
    SELECT 'act_wait' || n, 't1', 'w1', 'fn_a' FROM generate_series(1, 999) n`);
  await h.accept('fn_a');
  assert.equal((await h.invoke('fn_a')).statusCode, 429);
  await h.accept('fn_other');
});

scenario('a key counts per workspace and Function for 24 hours', async h => {
  const key = 'key-0000-0001';
  const [one, two] = await Promise.all([h.invoke('fn_a', { a: 1, b: 2 }, { key }), h.invoke('fn_a', { b: 2, a: 1 }, { key })]);
  assert.equal(one.statusCode, 202);
  assert.equal(two.statusCode, 202);
  assert.equal(one.body.invocationId, two.body.invocationId);
  assert.equal((await h.open()).length, 1);
  const conflict = await h.invoke('fn_a', { a: 2 }, { key });
  assert.equal(conflict.statusCode, 409);
  assert.equal(conflict.body.invocationId, undefined);
  assert.notEqual(await h.accept('fn_b', { a: 1, b: 2 }, { key }), one.body.invocationId);
  assert.notEqual(await h.accept('fn_other', { a: 1, b: 2 }, { key }), one.body.invocationId);

  await h.controlPlane().runner.drain();
  assert.equal(await h.accept('fn_a', { a: 1, b: 2 }, { key }), one.body.invocationId, 'also after the call ended');
  const client = await h.pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('app.tenant_id','t1',true),set_config('app.workspace_id','w1',true)");
    await client.query("UPDATE activation_dedup SET created_at=created_at - interval '24 hours'");
    await client.query('COMMIT');
  } finally { client.release(); }
  assert.notEqual(await h.accept('fn_a', { a: 1, b: 2 }, { key }), one.body.invocationId);
});

scenario('a waiting call runs the version it was accepted with, and the workers keep that version', async h => {
  const id = await h.accept('fn_a');
  const second = await publish(h.pool, 'fn_a', 't1', 'w1', 2000);
  const third = await publish(h.pool, 'fn_a', 't1', 'w1', 3000);
  assert.equal(new Set([h.revisions.fn_a, second, third]).size, 3);
  const listed = async () => (await selectComponents(h.pool, { tenantId: 't1', workspaceId: 'w1' },
    { env: ENV, objects: { get: async () => EVIDENCE } })).components
    .filter(component => component.action_id === 'fn_a').map(component => component.revision_id).sort();
  assert.deepEqual(await listed(), [h.revisions.fn_a, second, third].sort());
  await h.controlPlane().runner.drain();
  assert.equal(h.worker.calls[0].admitted_revision, h.revisions.fn_a);
  assert.equal((await h.state('fn_a', id)).revisionId, h.revisions.fn_a);
  assert.deepEqual(await listed(), [second, third].sort(), 'no longer kept once the call ended');
});

scenario('the workers keep an accepted version after the Function moves to another runtime', async h => {
  const id = await h.accept('fn_a');
  await select(h.pool, 'fn_a', 't1', 'w1', 'knative');
  await h.pool.query("UPDATE fn_actions SET runtime='nodejs:20' WHERE resource_id='fn_a'");
  const listed = async () => (await selectComponents(h.pool, { tenantId: 't1', workspaceId: 'w1' },
    { env: ENV, objects: { get: async () => EVIDENCE } })).components
    .filter(component => component.action_id === 'fn_a').map(component => component.revision_id);
  assert.deepEqual(await listed(), [h.revisions.fn_a]);
  await h.controlPlane().runner.drain();
  assert.equal((await h.state('fn_a', id)).status, 'completed');
  assert.deepEqual(await listed(), [], 'no longer kept once the call ended');
});

scenario('a repeated key is recognized after the signing key was rotated', async h => {
  const key = 'key-0000-0002';
  const done = await h.accept('fn_a', { a: 1 }, { key });
  await h.controlPlane().runner.drain();
  const waiting = await h.accept('fn_b', { a: 1 }, { key });
  const env = { ...ENV, WEBHOOK_SIGNING_KEY: randomUUID(), WEBHOOK_SIGNING_KEY_ID: 'rotated' };
  for (const [actionId, id] of [['fn_a', done], ['fn_b', waiting]]) {
    assert.equal(await h.accept(actionId, { a: 1 }, { key, env }), id);
    assert.equal((await h.invoke(actionId, { a: 2 }, { key, env })).statusCode, 409);
  }
});

scenario('a Function deleted while its call waits: never sent, not started, still found by its id', async h => {
  const id = await h.accept('fn_a');
  const fn = await store.getFnAction(h.pool, 'fn_a');
  assert.ok(await store.deleteFnAction(h.pool, fn));
  await h.controlPlane().runner.drain();
  assert.equal(h.worker.calls.length, 0);
  const ended = await h.state('fn_a', id);
  assert.equal(ended.status, 'not_started');
  assert.equal(ended.error.type, 'FUNCTION_DELETED');
  assert.equal((await h.get('fnActivationResult', 'fn_a', id)).statusCode, 200);
  assert.equal((await h.get('fnActivationLogs', 'fn_a', id)).statusCode, 200);
  for (const identity of [{ tenantId: 't2', roles: ['workspace_owner'], workspaceIds: ['w3'] },
    { tenantId: 't1', roles: ['workspace_owner'], workspaceIds: ['w2'] }]) {
    assert.equal((await h.get('fnActivation', 'fn_a', id, { identity })).statusCode, 404);
  }
  assert.equal((await h.get('fnActivation', 'fn_b', id)).statusCode, 404);
});

scenario('a Function whose deletion is pending is never sent', async h => {
  const id = await h.accept('fn_a');
  const cleanup = createRuntimeCleanupRepository(h.pool);
  const obligation = await cleanup.deferFunctionDeletion({ tenantId: 't1', workspaceId: 'w1', resourceId: 'fn_a',
    runtimeResourceName: null, correlationId: 'test' });
  await h.controlPlane().runner.drain();
  assert.equal(h.worker.calls.length, 0);
  assert.equal((await h.state('fn_a', id)).status, 'not_started');
  await cleanup.completeFunctionDeletion({ obligationId: obligation.obligationId, tenantId: 't1', resourceId: 'fn_a' });
  assert.equal((await h.state('fn_a', id)).status, 'not_started');
});

scenario('another tenant and another workspace see 404', async h => {
  const id = await h.accept('fn_a');
  for (const identity of [{ tenantId: 't2', roles: ['workspace_owner'], workspaceIds: ['w3'] },
    { tenantId: 't1', roles: ['workspace_owner'], workspaceIds: ['w2'] }]) {
    assert.equal((await h.invoke('fn_a', {}, { identity })).statusCode, 404);
    for (const handler of ['fnActivation', 'fnActivationLogs', 'fnActivationResult']) {
      assert.equal((await h.get(handler, 'fn_a', id, { identity })).statusCode, 404, handler);
    }
  }
  assert.equal((await h.open()).length, 1);
});

// The Kubernetes API of one Function's Knative Service: every deploy adds an immutable Revision.
async function knativeFunction(h, { readsRevisions = true } = {}) {
  await h.pool.query("UPDATE fn_actions SET ksvc_name='fn-a-service' WHERE resource_id='fn_a'");
  await select(h.pool, 'fn_a', 't1', 'w1', 'knative');
  const cluster = { revisions: new Map(), source: '', generation: 0, created: null, latestReady: null,
    onRead: async () => {}, reads: [], sent: [] };
  cluster.deploy = async (source, { ready = true } = {}) => {
    cluster.source = source;
    cluster.created = `fn-a-service-${String(++cluster.generation).padStart(5, '0')}`;
    cluster.revisions.set(cluster.created, ready);
    if (ready) cluster.latestReady = cluster.created;
    await h.pool.query("UPDATE fn_actions SET source_code=$1 WHERE resource_id='fn_a'", [source]);
    return cluster.created;
  };
  cluster.request = async (method, path) => {
    assert.equal(method, 'GET');
    await cluster.onRead(path);
    cluster.reads.push(path);
    const revision = /\/revisions\/([^/]+)$/.exec(path)?.[1];
    if (revision) {
      if (!readsRevisions) throw Object.assign(new Error('forbidden'), { statusCode: 403 });
      if (!cluster.revisions.has(revision)) throw Object.assign(new Error('not found'), { statusCode: 404 });
      return { status: { conditions: [{ type: 'Ready', status: cluster.revisions.get(revision) ? 'True' : 'Unknown' }] } };
    }
    return { metadata: { generation: cluster.generation, labels: buildFunctionOwnershipLabels({ tenantId: 't1', functionResourceId: 'fn_a' }) },
      spec: { template: { spec: { containers: [{ env: [{ name: 'FN_SRC', value: cluster.source }] }] } } },
      status: { observedGeneration: cluster.generation, latestCreatedRevisionName: cluster.created,
        latestReadyRevisionName: cluster.latestReady } };
  };
  cluster.accept = (value = 'k') => h.accept('fn_a', { value }, { functionKubernetesRequest: cluster.request });
  // What a Revision answers when asked directly: a removed one has no address, an unready one gives nothing.
  cluster.probe = async host => {
    const revision = host.split('.')[0];
    await cluster.onRead(`probe:${revision}`);
    cluster.reads.push(`probe:${revision}`);
    return !cluster.revisions.has(revision) ? 'absent' : cluster.revisions.get(revision) ? 'ready' : 'starting';
  };
  cluster.controlPlane = (options = {}) => h.controlPlane({ ...options, context: { functionKubernetesRequest: cluster.request,
    probeKnativeRevision: cluster.probe, invokeKnative: async (host, params, sendOptions) => {
      cluster.sent.push({ revision: host.split('.')[0], params, caller: sendOptions.caller, audience: sendOptions.audience,
        timeoutMs: sendOptions.timeoutMs });
      return { status: 'success', result: { ok: true }, logs: ['line'], durationMs: 2, statusCode: 200 };
    } } });
  return cluster;
}

const age = (h, id, seconds) => h.pool.query(`UPDATE function_background_calls
  SET accepted_at=clock_timestamp() - make_interval(secs => $2) WHERE activation_id=$1`, [id, seconds]);

scenario('a Knative call waits until its Revision is ready and is sent to that Revision', async h => {
  const cluster = await knativeFunction(h);
  const first = await cluster.deploy('one', { ready: false });
  const { runner } = cluster.controlPlane({ waitLimitMs: 600_000 });
  const id = await cluster.accept();
  await age(h, id, 599.9);
  await runner.drain();
  assert.equal((await h.state('fn_a', id)).status, 'not_started', 'the wait for readiness ends with the waiting limit');
  assert.equal((await h.state('fn_a', id)).error.type, 'VERSION_START_TIMEOUT');
  assert.equal(cluster.sent.length, 0);

  const next = await cluster.accept();
  cluster.revisions.set(first, true);
  cluster.latestReady = first;
  await runner.drain();
  assert.equal((await h.state('fn_a', next)).status, 'completed');
  assert.deepEqual(cluster.sent[0].params, { value: 'k' });
  assert.equal(cluster.sent[0].revision, first);
  assert.equal(cluster.sent[0].audience, 'fn-a-service');
  assert.equal(cluster.sent[0].caller.tenantId, 't1');
  assert.deepEqual((await h.get('fnActivationLogs', 'fn_a', next)).body.lines, ['line']);
});

scenario('a Knative call keeps the time limit of the version it was accepted with', async h => {
  const cluster = await knativeFunction(h);
  const limit = ms => h.pool.query("UPDATE fn_actions SET timeout_ms=$1 WHERE resource_id='fn_a'", [ms]);
  await cluster.deploy('one');
  await limit(60000);
  const id = await cluster.accept();
  await cluster.deploy('two');
  await limit(1000);
  await cluster.controlPlane().runner.drain();
  assert.equal((await h.state('fn_a', id)).status, 'completed');
  assert.equal(cluster.sent[0].timeoutMs, 90000);
});

for (const readsRevisions of [true, false]) {
  const access = readsRevisions ? '' : ' (no read access to Revisions)';
  scenario(`a redeploy before readiness is checked does not move an accepted Knative call${access}`, async h => {
    const cluster = await knativeFunction(h, { readsRevisions });
    const first = await cluster.deploy('one');
    const id = await cluster.accept();
    await cluster.deploy('two');
    await cluster.controlPlane().runner.drain();
    assert.equal((await h.state('fn_a', id)).status, 'completed');
    assert.deepEqual(cluster.sent.map(call => call.revision), [first]);
  });

  scenario(`a redeploy during the readiness check does not move an accepted Knative call${access}`, async h => {
    const cluster = await knativeFunction(h, { readsRevisions });
    const first = await cluster.deploy('one', { ready: false });
    const id = await cluster.accept();
    let redeployed = false;
    cluster.onRead = async () => {
      if (redeployed) return;
      redeployed = true;
      await cluster.deploy('two');
      cluster.revisions.set(first, true);
    };
    await cluster.controlPlane().runner.drain();
    assert.ok(redeployed);
    assert.equal((await h.state('fn_a', id)).status, 'completed');
    assert.deepEqual(cluster.sent.map(call => call.revision), [first]);
  });
}

scenario('without read access to Revisions, a replaced Revision that is not ready is waited for, not sent', async h => {
  const cluster = await knativeFunction(h, { readsRevisions: false });
  const first = await cluster.deploy('one', { ready: false });
  const id = await cluster.accept();
  await cluster.deploy('two');
  await age(h, id, 599.8);
  await cluster.controlPlane().runner.drain();
  const ended = await h.state('fn_a', id);
  assert.equal(ended.status, 'not_started');
  assert.equal(ended.error.type, 'VERSION_START_TIMEOUT');
  assert.ok(cluster.reads.includes(`probe:${first}`), 'the Revision itself was asked');
  assert.equal(cluster.sent.length, 0);
  assert.deepEqual(await h.open(), []);
});

scenario('without read access to Revisions, a removed Revision is never sent', async h => {
  const cluster = await knativeFunction(h, { readsRevisions: false });
  const first = await cluster.deploy('one');
  const id = await cluster.accept();
  await cluster.deploy('two');
  cluster.revisions.delete(first);
  await cluster.controlPlane().runner.drain();
  const ended = await h.state('fn_a', id);
  assert.equal(ended.status, 'not_started');
  assert.equal(ended.error.type, 'VERSION_REPLACED');
  assert.equal(cluster.sent.length, 0);
  assert.deepEqual(await h.open(), []);
});

test('a Revision is ready only when it answers for itself', async () => {
  let reply = [200, { status: 'ready' }];
  const methods = [];
  const server = http.createServer((req, res) => {
    methods.push(req.method);
    if (!reply) return;
    res.writeHead(reply[0]);
    res.end(JSON.stringify(reply[1]));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const ask = (host = '127.0.0.1', options) => probeKnativeRevision(host, { port: server.address().port, timeoutMs: 200, ...options });
  try {
    assert.equal(await ask(), 'ready');
    for (reply of [[503, {}], [404, {}], [200, { other: true }], null]) assert.equal(await ask(), 'starting');
    const unknown = code => (host, options, done) => done(Object.assign(new Error(code), { code }));
    assert.equal(await ask('revision.test', { lookup: unknown('ENOTFOUND') }), 'absent');
    assert.equal(await ask('revision.test', { lookup: unknown('EAI_AGAIN') }), 'starting');
    assert.ok(methods.every(method => method === 'GET'), 'asking never runs the Function');
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

const deletion = h => createRuntimeCleanupRepository(h.pool).deferFunctionDeletion({ tenantId: 't1', workspaceId: 'w1',
  resourceId: 'fn_a', runtimeResourceName: null, correlationId: 'test' });
const assertDeletedUnsent = async (h, id) => {
  const ended = (await h.pool.query('SELECT sent_at, closed_at FROM function_background_calls WHERE activation_id=$1', [id])).rows[0];
  assert.equal(ended.sent_at, null);
  assert.ok(ended.closed_at);
};

scenario('a Function deleted while its call is prepared is never sent', async h => {
  const cluster = await knativeFunction(h);
  await cluster.deploy('one');
  const id = await cluster.accept();
  let deleted = false;
  cluster.onRead = async () => {
    if (deleted) return;
    deleted = true;
    await deletion(h);
  };
  await cluster.controlPlane().runner.drain();
  assert.ok(deleted);
  assert.equal(cluster.sent.length, 0);
  await assertDeletedUnsent(h, id);
  assert.equal((await h.pool.query('SELECT status, call_metadata FROM fn_activations WHERE activation_id=$1', [id]))
    .rows[0].call_metadata.error.type, 'FUNCTION_DELETED');
});

scenario('a deletion that is committing when the call is about to be sent is waited for', async h => {
  const id = await h.accept('fn_a');
  const client = await h.pool.connect();
  let draining;
  try {
    await client.query('BEGIN');
    await client.query("UPDATE fn_actions SET lifecycle_status='deletion_pending' WHERE resource_id='fn_a'");
    draining = h.controlPlane().runner.drain();
    // The send transition queues behind the deletion's lock on the Function.
    for (let n = 0; ; n++) {
      const { rows } = await h.pool.query(`SELECT 1 FROM pg_stat_activity
        WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE '%FOR SHARE%'`);
      if (rows.length) break;
      assert.ok(n < 500, 'the send did not wait for the deletion');
      await sleep(10);
    }
    await client.query('COMMIT');
  } finally { client.release(); }
  await draining;
  assert.equal(h.worker.calls.length, 0);
  await assertDeletedUnsent(h, id);
});

for (const [name, remove] of [
  ['deleted', async h => assert.ok(await store.deleteFnAction(h.pool, await store.getFnAction(h.pool, 'fn_a')))],
  ['pending deletion', deletion],
]) {
  scenario(`a Function ${name} while the dispatcher token is acquired is never sent`, async h => {
    const id = await h.accept('fn_a');
    let removed = false;
    h.worker.onToken = async () => {
      if (removed) return;
      // The send mark is committed by now, so the deletion leaves the call to its sender.
      assert.ok((await h.open())[0].sent_at);
      await remove(h);
      removed = true;
    };
    await h.controlPlane().runner.drain();
    assert.ok(removed);
    assert.equal(h.worker.calls.length, 0);
    const ended = await h.state('fn_a', id);
    assert.equal(ended.status, 'not_started');
    assert.equal(ended.error.type, 'FUNCTION_DELETED');
    await assertDeletedUnsent(h, id);
  });
}

scenario('a full worker is not offered a call of a deleted Function again', async h => {
  let attempts = 0;
  h.worker.answer = async () => { attempts++; await deletion(h); return busy(); };
  const id = await h.accept('fn_a');
  const { runner } = h.controlPlane();
  await runner.drain();
  assert.equal(attempts, 1);
  await sleep(40);
  await runner.drain();
  assert.equal(attempts, 1);
  await assertDeletedUnsent(h, id);
});

scenario('a Knative call whose Revision is gone, or cannot be determined, is never sent', async h => {
  const cluster = await knativeFunction(h);
  const first = await cluster.deploy('one');
  const id = await cluster.accept();
  await cluster.deploy('two');
  cluster.revisions.delete(first);
  await cluster.controlPlane().runner.drain();
  assert.equal((await h.state('fn_a', id)).error.type, 'VERSION_REPLACED');

  // The Service does not show the stored source yet: nothing to pin, so no 202.
  await h.pool.query("UPDATE fn_actions SET source_code='not deployed' WHERE resource_id='fn_a'");
  const unresolved = await h.invoke('fn_a', {}, { functionKubernetesRequest: cluster.request });
  assert.equal(unresolved.statusCode, 503);
  assert.equal(unresolved.body.invocationId, undefined);
  assert.equal(cluster.sent.length, 0);
  assert.deepEqual(await h.open(), []);
});

scenario('a call whose waiting time ends while it is prepared is not sent', async h => {
  const cluster = await knativeFunction(h);
  await cluster.deploy('one');
  const id = await cluster.accept();
  // The Revision is ready, but the limit has passed by the time it says so.
  cluster.onRead = async () => { await age(h, id, 601); };
  await cluster.controlPlane().runner.drain();
  const ended = await h.state('fn_a', id);
  assert.equal(ended.status, 'not_started');
  assert.equal(ended.error.kind, 'platform');
  assert.equal(cluster.sent.length, 0);
  assert.deepEqual(await h.open(), []);
});

scenario('a full worker is not asked again after the waiting time ends', async h => {
  let at = Date.now();
  const attempts = [];
  h.worker.answer = () => { attempts.push(at); return busy(); };
  const id = await h.accept('fn_a');
  await age(h, id, 598);
  const started = at;
  await h.controlPlane({ context: { nativeDispatcherOptions: { now: () => at, sleep: async ms => { at += ms; } } } }).runner.drain();
  assert.ok(attempts.length > 1);
  assert.ok(attempts.every(time => time - started < 2000), 'no attempt after the two seconds that were left');
});

scenario('a call being offered to a full worker keeps its place among the waiting calls', async h => {
  let answer;
  let asked = false;
  const held = new Promise(resolve => { answer = resolve; });
  h.worker.answer = async () => { asked = true; await held; return busy(); };
  await h.accept('fn_a', {}, { maxWaitingCalls: 1 });
  const { runner } = h.controlPlane();
  const draining = runner.drain();
  while (!asked) await sleep(10);
  const during = await Promise.all([1, 2, 3].map(() => h.invoke('fn_a', {}, { maxWaitingCalls: 1 })));
  assert.deepEqual(during.map(response => response.statusCode), [429, 429, 429]);
  answer();
  await draining;
  assert.equal((await h.invoke('fn_a', {}, { maxWaitingCalls: 1 })).statusCode, 429);
  assert.equal((await h.open()).length, 1);
});

scenario('over HTTP the key of a background call is kept with the call', async h => {
  const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwks = http.createServer((req, res) => res.end(JSON.stringify({ keys: [{ ...keys.publicKey.export({ format: 'jwk' }), kid: 'k', alg: 'RS256' }] })));
  await new Promise(resolve => jwks.listen(0, '127.0.0.1', resolve));
  const issuer = `http://127.0.0.1:${jwks.address().port}/realms/platform`;
  const database = (await h.pool.query('SELECT current_database() AS name')).rows[0].name;
  const url = new URL(process.env.DATABASE_URL);
  url.pathname = `/${database}`;
  // The server runs in its own process: its pool is private and lives as long as it does.
  const env = { ...process.env, ...ENV, DB_URL: url.href, KEYCLOAK_JWKS_URL: `${issuer}/protocol/openid-connect/certs`, PGSSLMODE: 'disable' };
  delete env.KEYCLOAK_ISSUER;
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    const { server, loadRoutes } = await import(${JSON.stringify(new URL('../../server.mjs', import.meta.url).href)});
    loadRoutes();
    server.listen(0, '127.0.0.1', () => process.stdout.write('PORT=' + server.address().port + '\\n'));
  `], { env, stdio: ['ignore', 'pipe', 'inherit'] });
  try {
    const port = await new Promise((resolve, reject) => {
      let output = '';
      child.stdout.on('data', chunk => {
        output += chunk;
        const found = /PORT=(\d+)/.exec(output);
        if (found) resolve(found[1]);
      });
      child.once('exit', code => reject(new Error(`server process ended with ${code}`)));
    });
    const part = value => Buffer.from(JSON.stringify(value)).toString('base64url');
    const content = `${part({ alg: 'RS256', kid: 'k' })}.${part({ iss: issuer, sub: 'u1', tenant_id: 't1', workspace_id: 'w1',
      exp: Math.floor(Date.now() / 1000) + 300, realm_access: { roles: ['workspace_owner'] } })}`;
    const token = `${content}.${sign('sha256', Buffer.from(content), keys.privateKey).toString('base64url')}`;
    const post = async body => {
      const response = await fetch(`http://127.0.0.1:${port}/v1/functions/actions/fn_a/invocations`, { method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'idempotency-key': 'http-key-0001' }, body: JSON.stringify(body) });
      return { status: response.status, body: await response.json() };
    };
    const first = await post({ parameters: { a: 1 }, responseMode: 'accepted' });
    assert.equal(first.status, 202, JSON.stringify(first.body));
    const repeat = await post({ parameters: { a: 1 }, responseMode: 'accepted' });
    assert.equal(repeat.status, 202);
    assert.equal(repeat.body.invocationId, first.body.invocationId);
    assert.equal((await post({ parameters: { a: 2 }, responseMode: 'accepted' })).status, 409);
  } finally {
    const exited = new Promise(resolve => child.once('exit', resolve));
    if (child.kill()) await exited;
    jwks.closeAllConnections();
    jwks.close();
  }
});

scenario('a background call accepted before an engine change negotiates when sent and records one activation', async h => {
  await publish(h.pool, 'fn_a', 't1', 'w1', 1000, '49.0.5');
  const id = await h.accept('fn_a', { value: 'before-change' });
  assert.equal(h.worker.calls.length, 0);
  h.worker.answer = request => request.projection.engine_version === '48.0.12'
    ? Response.json(workerResult(request))
    : workerEngineRefusal(request);
  const control = h.controlPlane({ context: { nativeDispatcherOptions: { sleep: async () => {} } } });
  await control.runner.drain();
  assert.equal(h.worker.calls.length, 2);
  assert.deepEqual(h.worker.calls.map(request => request.projection.engine_version), ['49.0.5', '48.0.12']);
  assert.equal(h.worker.calls[0].activation_id, h.worker.calls[1].activation_id);
  assert.equal(h.worker.calls[0].attempt_id, h.worker.calls[1].attempt_id);
  assert.equal(h.worker.calls[0].deadline, h.worker.calls[1].deadline);
  assert.equal((await h.state('fn_a', id)).status, 'completed');
  const rows = await h.pool.query('SELECT activation_id FROM fn_activations WHERE activation_id=$1', [id]);
  assert.equal(rows.rows.length, 1);
});
