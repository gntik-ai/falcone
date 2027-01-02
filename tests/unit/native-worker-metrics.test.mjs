import test from 'node:test';
import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { createEngineClient, createNativeMetrics, createNativeWorker, executeNativeTask, startNativeHost, loadConfig, NATIVE_TASK_TYPES, STEP_ERROR_CLASSES } from '../../apps/workflow-worker/src/native-worker-runtime.mjs';
import { mintExecutionToken } from '../../apps/workflow-worker/src/activities/execution-token.mjs';
import { TaskError } from '../../apps/workflow-worker/src/activities/task-context.mjs';
import { mapPgError } from '../../apps/control-plane-executor/src/runtime/errors.mjs';
import { parsePrometheusText } from '../support/prometheus-text.mjs';

const scope = { tenantId: 'private-tenant', workspaceId: 'private-workspace' };
const config = { concurrency: 8, workspaceConcurrency: 2, graceMs: 200, healthPort: 0, metricsPort: 0,
  invokeOrigin: 'http://localhost', excludeFunctions: [] };
const store = { scopes: async () => [scope], owns: async () => true, credential: async () => undefined,
  probe: async () => {}, probeScope: async () => scope };
const task = type => ({ ...scope, type, runId: 'private-run', rootRunId: 'private-flow', operationId: 'private-step',
  attemptId: 'attempt', fencingToken: '1', expectedRevision: '0', leaseUntil: new Date(Date.now() + 30000).toISOString() });
const sample = metrics => parsePrometheusText(metrics.render());
async function until(predicate, timeout = 4000) {
  const end = Date.now() + timeout;
  while (!predicate()) { assert.ok(Date.now() < end, 'Timed out'); await delay(5); }
}
function fixture(type, extra = {}) {
  const reports = [];
  return { scope, task: task(type), config, store, metrics: createNativeMetrics(), log: () => {},
    engine: async (_, operation, body) => {
      if (['complete', 'fail'].includes(operation)) reports.push({ operation, body });
      return { accepted: true, leaseUntil: new Date(Date.now() + 30000).toISOString() };
    }, reports, ...extra };
}

test('every native kind records each result once with only fixed series and labels', async () => {
  const metrics = createNativeMetrics({ now: () => 0 });
  for (const type of NATIVE_TASK_TYPES) {
    for (const result of ['success', 'error', 'timeout', 'cancelled']) {
      const f = fixture(type, { metrics, run: async () => {
        if (result !== 'success') throw new TaskError(result === 'timeout' ? 'REQUEST_TIMEOUT' : result === 'cancelled' ? 'CANCELLED' : 'MADE_UP_CODE', [...Object.values(scope), 'private-run', 'private-flow', 'private-step'].join(' '));
        return {};
      } });
      const before = sample(metrics);
      await executeNativeTask(f);
      const expected = new Map(before);
      const labels = `step_kind="${type}",result="${result}"`;
      for (const bound of ['0.005', '0.01', '0.025', '0.05', '0.1', '0.25', '0.5', '1', '2.5', '5', '10', '30', '60', '300', '+Inf']) {
        expected.set(`falcone_flow_step_duration_seconds_bucket{${labels},le="${bound}"}`, 1);
      }
      expected.set(`falcone_flow_step_duration_seconds_count{${labels}}`, 1);
      expected.set(`falcone_flow_step_duration_seconds_sum{${labels}}`, 0);
      expected.set(`falcone_flow_steps_running{step_kind="${type}"}`, 0);
      if (result !== 'success') expected.set(`falcone_flow_step_errors_total{step_kind="${type}",error_class="${result === 'error' ? 'platform' : result}"}`, 1);
      assert.deepEqual(sample(metrics), expected);
      assert.equal(f.reports.length, 1);
      assert.equal(sample(metrics).get(`falcone_flow_step_duration_seconds_count{step_kind="${type}",result="${result}"}`), 1);
      assert.equal(sample(metrics).get(`falcone_flow_steps_running{step_kind="${type}"}`), 0);
    }
  }
  const f = fixture('invented-type', { metrics, run: () => assert.fail('Unknown type executed') });
  await executeNativeTask(f);
  assert.equal(sample(metrics).get('falcone_flow_step_errors_total{step_kind="other",error_class="platform"}'), 1);
  const text = metrics.render();
  for (const secret of [...Object.values(scope), 'private-run', 'private-flow', 'private-step', 'invented-type', 'MADE_UP_CODE']) assert.ok(!text.includes(secret));
  assert.deepEqual([...text.matchAll(/^# TYPE (\S+)/gm)].map(m => m[1]), [
    'falcone_flow_step_duration_seconds', 'falcone_flow_steps_running', 'falcone_flow_step_errors_total',
    'falcone_flow_worker_claims_total', 'falcone_flow_worker_report_retries_total',
    'falcone_flow_worker_last_claim_age_seconds', 'falcone_flow_worker_capacity', 'falcone_flow_worker_in_use',
  ]);
  for (const key of sample(metrics).keys()) {
    const labels = [...key.matchAll(/([a-z_]+)="/g)].map(m => m[1]);
    const expected = key.startsWith('falcone_flow_step_duration') ? ['step_kind', 'result', ...(key.includes('_bucket{') ? ['le'] : [])]
      : key.startsWith('falcone_flow_steps_running') ? ['step_kind']
        : key.startsWith('falcone_flow_step_errors') ? ['step_kind', 'error_class'] : [];
    assert.deepEqual(labels, expected);
  }
});

test('ambiguous invocation records only unknown outcome; broken counters preserve reports', async () => {
  const f = fixture('http.request', { run: () => assert.fail('Ambiguous task executed') });
  f.task.ambiguous = true;
  await executeNativeTask(f);
  assert.equal(sample(f.metrics).get('falcone_flow_step_errors_total{step_kind="http.request",error_class="unknown outcome"}'), 1);
  assert.ok(!f.metrics.render().includes('falcone_flow_step_duration_seconds_count'));
  const throwing = new Proxy({}, { get: () => { throw Error('counter failed'); } });
  const g = fixture('http.request', { metrics: throwing, run: async () => ({ preserved: true }) });
  await executeNativeTask(g);
  assert.deepEqual(g.reports[0].body.output, { preserved: true });
});

test('lost reports count retries; heartbeats do not; duration excludes credentials and reports', async () => {
  let now = 0, attempts = 0;
  const metrics = createNativeMetrics({ now: () => now });
  const f = fixture('http.request', { metrics,
    store: { ...store, credential: async () => { now += 100000; } },
    run: async () => { now += 250; await delay(60); return {}; },
    engine: async (_, operation) => {
      if (operation === 'complete') { now += 100000; if (++attempts === 1) throw new TaskError('ENGINE_UNAVAILABLE', '', true); }
      return { accepted: true, leaseUntil: new Date(Date.now() + 150).toISOString() };
    } });
  f.task.leaseUntil = new Date(Date.now() + 150).toISOString();
  await executeNativeTask(f);
  assert.equal(sample(metrics).get('falcone_flow_worker_report_retries_total'), 1);
  assert.equal(sample(metrics).get('falcone_flow_step_duration_seconds_sum{step_kind="http.request",result="success"}'), 0.25);
});

test('claims have task, empty, refused and error; idle lookups refresh age, outages do not', async () => {
  for (const result of ['task', 'empty', 'refused', 'error']) {
    let now = 0;
    const metrics = createNativeMetrics({ now: () => now });
    const engine = createEngineClient({ engineOrigin: 'http://localhost', requestTimeoutMs: 1000 }, () => 'test',
      async url => {
        if (!url.endsWith('/claim')) return Response.json({ accepted: true });
        now = 100000;
        if (result === 'error') throw Error('offline');
        return result === 'refused' ? new Response(null, { status: 403 })
          : Response.json(result === 'empty' ? null : task('http.request'));
      });
    const worker = createNativeWorker({ config, store, metrics, log: () => {}, run: async () => ({}), engine });
    await until(() => (sample(metrics).get(`falcone_flow_worker_claims_total{result="${result}"}`) ?? 0) > 0);
    assert.equal(sample(metrics).get('falcone_flow_worker_last_claim_age_seconds'), ['refused', 'error'].includes(result) ? 100 : 0);
    now += 1000;
    assert.equal(sample(metrics).get('falcone_flow_worker_last_claim_age_seconds'), ['refused', 'error'].includes(result) ? 101 : 1);
    worker.stop(); await worker.done;
    assert.equal(sample(metrics).get('falcone_flow_worker_in_use'), 0);
    const labels = [...sample(metrics).keys()].filter(k => k.startsWith('falcone_flow_worker_claims_total{'));
    assert.deepEqual(labels, [`falcone_flow_worker_claims_total{result="${result}"}`]);
  }
  let now = 0, offline = false;
  const metrics = createNativeMetrics({ now: () => now });
  const worker = createNativeWorker({ config, metrics, log: () => {},
    store: { scopes: async () => { now += 1000; if (offline) throw Error('offline'); return []; } } });
  await delay(10);
  assert.equal(sample(metrics).get('falcone_flow_worker_last_claim_age_seconds'), 0);
  offline = true; now += 10000;
  assert.equal(sample(metrics).get('falcone_flow_worker_last_claim_age_seconds'), 10);
  worker.stop(); await worker.done;
});

test('200 concurrent steps release running and reserved capacity after abort', async t => {
  const metrics = createNativeMetrics();
  let offered = 0, started = 0;
  const worker = createNativeWorker({ config: { ...config, concurrency: 200, workspaceConcurrency: 200, graceMs: 10 },
    store: { ...store, scopes: async () => Array.from({ length: 200 }, (_, i) => ({ ...scope, workspaceId: `private-workspace-${i}` })) },
    metrics, log: () => {}, engine: async (claimedScope, operation) => operation === 'claim'
      ? (++offered <= 200 ? { ...task('http.request'), ...claimedScope } : null) : { accepted: true },
    run: async ({ context }) => { started++; await once(context.signal, 'abort'); } });
  t.after(async () => { worker.stop(); await worker.done; });
  await until(() => started === 200);
  assert.equal(sample(metrics).get('falcone_flow_steps_running{step_kind="http.request"}'), 200);
  assert.equal(sample(metrics).get('falcone_flow_worker_in_use'), 200);
  worker.stop(); await worker.done; await delay(0);
  assert.equal(sample(metrics).get('falcone_flow_steps_running{step_kind="http.request"}'), 0);
  assert.equal(sample(metrics).get('falcone_flow_worker_in_use'), 0);
  assert.equal(sample(metrics).get('falcone_flow_step_duration_seconds_count{step_kind="http.request",result="cancelled"}'), 200);
});

async function freePort() {
  const server = createServer(); server.listen(0); await once(server, 'listening');
  const port = server.address().port; await new Promise(resolve => server.close(resolve)); return port;
}
test('metrics port serves only GET /metrics and stays up through SIGTERM draining', async () => {
  const metrics = createNativeMetrics(); let release, started = false, offered = false;
  const host = await startNativeHost({ config: { ...config, metricsPort: await freePort(), graceMs: 1000 }, store, metrics,
    readKey: async () => {}, probeEngine: async () => {}, log: () => {},
    engine: async (_, op) => op === 'claim' ? (offered ? null : (offered = true, task('http.request'))) : { accepted: true },
    run: async () => { started = true; await new Promise(resolve => { release = resolve; }); return {}; } });
  try {
    await until(() => started);
    const url = `http://127.0.0.1:${host.metricsServer.address().port}`;
    assert.equal((await fetch(url + '/readyz')).status, 404);
    assert.equal((await fetch(url + '/metrics', { method: 'POST' })).status, 404);
    process.emit('SIGTERM');
    const response = await fetch(url + '/metrics'); assert.equal(response.status, 200);
    parsePrometheusText(await response.text());
    release(); await host.done;
    assert.equal(sample(metrics).get('falcone_flow_step_duration_seconds_count{step_kind="http.request",result="success"}'), 1);
  } finally { release?.(); host.stop(); await host.done; }
});

test('disabled, invalid, conflicting and occupied metrics ports preserve steps and readiness', async () => {
  const occupied = createServer(); occupied.listen(0); await once(occupied, 'listening');
  try {
    for (const port of [0, NaN, -1, 65536, occupied.address().port]) {
      let ran = false, offered = false; const logs = [];
      const host = await startNativeHost({ config: { ...config, metricsPort: port }, store, log: line => logs.push(line),
        readKey: async () => {}, probeEngine: async () => {},
        engine: async (_, op) => op === 'claim' ? (offered ? null : (offered = true, task('http.request'))) : { accepted: true },
        run: async () => { ran = true; return {}; } });
      try {
        await until(() => ran);
        assert.equal((await fetch(`http://127.0.0.1:${host.server.address().port}/readyz`)).status, 200);
        assert.equal(logs.length, port === 0 ? 0 : 1);
      } finally { host.stop(); await host.done; }
    }
    const port = await freePort(); const logs = [];
    const host = await startNativeHost({ config: { ...config, healthPort: port, metricsPort: port }, store: { ...store, scopes: async () => [] },
      log: line => logs.push(line), readKey: async () => {}, probeEngine: async () => {} });
    assert.equal((await fetch(`http://127.0.0.1:${port}/readyz`)).status, 200);
    host.stop(); await host.done; assert.equal(logs.length, 1);
  } finally { occupied.close(); }
});

test('lost leases count cancelled once for every kind, even when execution ignores abort', async () => {
  for (const type of NATIVE_TASK_TYPES) {
    const f = fixture(type, { run: async () => new Promise(() => {}),
      engine: async (_, operation) => ({ accepted: operation === 'begin' }) });
    f.task.leaseUntil = new Date(Date.now() + 30).toISOString();
    await executeNativeTask(f);
    assert.equal(f.reports.length, 0);
    assert.equal(sample(f.metrics).get(`falcone_flow_steps_running{step_kind="${type}"}`), 0);
    assert.equal(sample(f.metrics).get(`falcone_flow_step_errors_total{step_kind="${type}",error_class="cancelled"}`), 1);
    assert.equal(sample(f.metrics).get(`falcone_flow_step_duration_seconds_count{step_kind="${type}",result="cancelled"}`), 1);
  }
});

test('credential waits reserve a place without running a step and release it on abort', async () => {
  const metrics = createNativeMetrics(); let waiting = false, offered = false;
  const worker = createNativeWorker({ config: { ...config, graceMs: 10 }, metrics, log: () => {},
    store: { ...store, credential: async () => { waiting = true; await new Promise(() => {}); } },
    engine: async (_, operation) => operation === 'claim' ? (offered ? null : (offered = true, task('http.request'))) : { accepted: true },
    run: () => assert.fail('Credentials never arrived') });
  try {
    await until(() => waiting);
    assert.equal(sample(metrics).get('falcone_flow_worker_in_use'), 1);
    assert.ok(!metrics.render().includes('falcone_flow_steps_running{'));
  } finally { worker.stop(); await worker.done; await delay(0); }
  assert.equal(sample(metrics).get('falcone_flow_worker_in_use'), 0);
  assert.equal(sample(metrics).get('falcone_flow_step_errors_total{step_kind="http.request",error_class="cancelled"}'), 1);
  assert.ok(!metrics.render().includes('falcone_flow_step_duration_seconds_count'));
});


for (const phase of ['step execution', 'credential wait']) {
  test(`abort during ${phase} counts cancelled once without logging a task failure`, async () => {
    const controller = new AbortController();
    const logs = [];
    let waiting = false;
    const f = fixture('http.request', {
      signal: controller.signal,
      log: line => logs.push(JSON.parse(line)),
      ...(phase === 'credential wait' ? {
        store: { ...store, credential: async () => {
          waiting = true;
          throw new TaskError('EXECUTION_CREDENTIAL_MISSING_OR_MISMATCHED', 'Not yet available');
        } },
        run: () => assert.fail('Credentials never arrived'),
      } : {
        run: async ({ context }) => {
          waiting = true;
          await delay(30000, undefined, { signal: context.signal });
        },
      }),
    });
    const executing = executeNativeTask(f);
    await until(() => waiting);
    controller.abort();
    await executing;
    // Let the rejected dependency reach the inner catch after the abort race ends.
    await delay(0);
    assert.deepEqual(logs.filter(line => line.event === 'native_worker_task_failed'), []);
    assert.deepEqual(f.reports, []);
    const samples = sample(f.metrics);
    const errors = [...samples].filter(([key]) => key.startsWith('falcone_flow_step_errors_total'));
    assert.deepEqual(errors, [['falcone_flow_step_errors_total{step_kind="http.request",error_class="cancelled"}', 1]]);
    const durations = [...samples].filter(([key]) => key.startsWith('falcone_flow_step_duration_seconds_count'));
    assert.deepEqual(durations, phase === 'step execution'
      ? [['falcone_flow_step_duration_seconds_count{step_kind="http.request",result="cancelled"}', 1]] : []);
    assert.equal(samples.get('falcone_flow_steps_running{step_kind="http.request"}') ?? 0, 0);
  });
}

test('metrics setting defaults to 9465 and invalid settings do not invalidate worker configuration', async () => {
  const env = Object.fromEntries(Object.entries({ ENGINE_URL: 'http://localhost', ISSUER: 'worker',
    AUDIENCE: 'engine', CALLER: 'worker', KEY_ID: 'mounted-key-id', ACTOR_SUBJECT: 'worker', SIGNING_KEY_FILE: '/mounted/key' })
    .map(([key, value]) => [`NATIVE_WORKER_${key}`, value]));
  assert.equal((await loadConfig(env)).metricsPort, 9465);
  assert.equal((await loadConfig({ ...env, NATIVE_WORKER_METRICS_PORT: '0' })).metricsPort, 0);
  assert.ok(Number.isNaN((await loadConfig({ ...env, NATIVE_WORKER_METRICS_PORT: 'invalid' })).metricsPort));
});


test('real validation and tenant function failures are user errors', async () => {
  for (const [type, code] of [['http.request', 'VALIDATION_ERROR'], ['functions.invoke', 'FUNCTION_ERROR'], ['functions.invoke', 'FUNCTION_NOT_FOUND']]) {
    const f = fixture(type, {
      assertion: () => 'test',
      store: { ...store, credential: async () => mintExecutionToken(scope.tenantId, scope.workspaceId) },
      fetchImpl: async () => code === 'FUNCTION_NOT_FOUND'
        ? Response.json({ code }, { status: 404 })
        : Response.json({ status: 'error', activationId: 'activation', result: null, error: 'Tenant code failed' }),
    });
    f.task.input = {};
    f.task.target = 'tenant-function';
    await executeNativeTask(f);
    assert.equal(f.reports[0]?.body.error?.code, code);
    assert.equal(sample(f.metrics).get(`falcone_flow_step_errors_total{step_kind="${type}",error_class="user"}`), 1);
    assert.ok(!f.metrics.render().includes('error_class="platform"'));
  }
});

test('shutdown aborting a pending real engine claim does not count an error', async () => {
  let pending = false;
  const metrics = createNativeMetrics();
  const engine = createEngineClient({ engineOrigin: 'http://localhost', requestTimeoutMs: 1000 }, () => 'test',
    async (_, { signal }) => {
      pending = true;
      await once(signal, 'abort');
      throw signal.reason;
    });
  const worker = createNativeWorker({ config, store, metrics, engine, log: () => {} });
  await until(() => pending);
  worker.stop(); await worker.done;
  assert.deepEqual([...sample(metrics).keys()].filter(key => key.startsWith('falcone_flow_worker_claims_total{')), []);
  assert.equal(sample(metrics).get('falcone_flow_worker_in_use'), 0);
});


test('real db.query classifies mapped Postgres author errors as user errors', async () => {
  for (const [pgCode, code] of [
    ['42P01', 'TABLE_NOT_FOUND'], ['23505', 'UNIQUE_VIOLATION'],
    ['23503', 'FOREIGN_KEY_VIOLATION'], ['23502', 'NOT_NULL_VIOLATION'],
    ['23514', 'CHECK_VIOLATION'], ['22003', 'DATA_EXCEPTION'], ['42601', 'SYNTAX_OR_ACCESS'],
  ]) {
    let executed = false;
    const f = fixture('db.query', {
      store: { ...store, credential: async () => mintExecutionToken(scope.tenantId, scope.workspaceId) },
      deps: { executePostgresData: async (_, params) => {
        executed = true;
        assert.equal(params.tableName, 'private-table');
        throw mapPgError({ code: pgCode });
      } },
    });
    f.task.input = { engine: 'postgres', operation: 'insert', tableName: 'private-table', values: {} };
    await executeNativeTask(f);
    assert.equal(executed, true);
    assert.equal(f.reports.length, 1);
    assert.equal(f.reports[0].operation, 'fail');
    assert.equal(f.reports[0].body.error.code, code);
    assert.equal(sample(f.metrics).get('falcone_flow_step_errors_total{step_kind="db.query",error_class="user"}'), 1);
    assert.equal(sample(f.metrics).get('falcone_flow_step_duration_seconds_count{step_kind="db.query",result="error"}'), 1);
    assert.equal(sample(f.metrics).get('falcone_flow_steps_running{step_kind="db.query"}'), 0);
    assert.ok(!f.metrics.render().includes('error_class="platform"'));
    assert.ok(!f.metrics.render().includes('private-table'));
  }
});

test('known missing host and provider errors are user errors while transient DNS and unknown codes stay platform', async () => {
  for (const [type, code, retryable, errorClass] of [
    ['http.request', 'HOST_NOT_FOUND', false, 'user'],
    ['http.request', 'HOST_NOT_FOUND', true, 'platform'],
    ['llm.complete', 'LLM_PROVIDER_MISSING', false, 'user'],
    ['db.query', 'NEW_UNKNOWN_ERROR', false, 'platform'],
  ]) {
    const f = fixture(type, { run: async () => { throw new TaskError(code, code, retryable); } });
    await executeNativeTask(f);
    assert.equal(f.reports[0].body.error.code, code);
    assert.equal(sample(f.metrics).get(`falcone_flow_step_errors_total{step_kind="${type}",error_class="${errorClass}"}`), 1);
  }
});


for (const failing of [false, true]) {
  test(`heartbeat refused just after a ${failing ? 'failing' : 'successful'} step counts only cancelled`, async () => {
    let answerHeartbeat, heartbeatStarted = false, now = 0;
    const metrics = createNativeMetrics({ now: () => now });
    const f = fixture('http.request', { metrics,
      engine: async (_, operation) => {
        if (operation === 'heartbeat') {
          heartbeatStarted = true;
          return new Promise(resolve => { answerHeartbeat = resolve; });
        }
        assert.equal(operation, 'begin', 'No result is reported after lease loss');
        return { accepted: true };
      },
      run: async () => {
        await until(() => heartbeatStarted);
        now = 250;
        if (failing) throw new TaskError('MONGO_CONFLICT', 'private-step');
        return {};
      } });
    f.task.leaseUntil = new Date(Date.now() + 900).toISOString();
    const executing = executeNativeTask(f);
    await until(() => heartbeatStarted && sample(metrics).get('falcone_flow_steps_running{step_kind="http.request"}') === 0);
    assert.ok(!metrics.render().includes('falcone_flow_step_duration_seconds_count'));
    now = 100000;
    answerHeartbeat({ accepted: false });
    await executing;
    const samples = sample(metrics);
    assert.equal(samples.get('falcone_flow_step_duration_seconds_sum{step_kind="http.request",result="cancelled"}'), 0.25);
    assert.equal(samples.get('falcone_flow_step_errors_total{step_kind="http.request",error_class="cancelled"}'), 1);
    assert.equal([...samples.keys()].filter(k => k.startsWith('falcone_flow_step_duration_seconds_count')).length, 1);
    assert.equal([...samples.keys()].filter(k => k.startsWith('falcone_flow_step_errors_total')).length, 1);
  });
}

test('heartbeat refused during repeated reporting preserves the recorded step result', async () => {
  for (const failing of [false, true]) {
    let reports = 0, repeated = false;
    const f = fixture('http.request', {
      engine: async (_, operation, body, signal) => {
        if (operation === 'begin') return { accepted: true };
        if (operation === 'heartbeat') {
          assert.ok(repeated, 'Refusal happens during the repeated report');
          return { accepted: false };
        }
        reports++;
        if (reports === 1) throw new TaskError('ENGINE_UNAVAILABLE', '', true);
        repeated = true;
        await once(signal, 'abort');
        throw signal.reason;
      },
      run: async () => { if (failing) throw new TaskError('MONGO_CONFLICT', 'private-step'); return {}; },
    });
    f.task.leaseUntil = new Date(Date.now() + 1500).toISOString();
    await executeNativeTask(f);
    const samples = sample(f.metrics);
    assert.equal(reports, 2);
    assert.equal(samples.get('falcone_flow_worker_report_retries_total'), 1);
    assert.equal(samples.get(`falcone_flow_step_duration_seconds_count{step_kind="http.request",result="${failing ? 'error' : 'success'}"}`), 1);
    assert.equal(samples.get('falcone_flow_step_errors_total{step_kind="http.request",error_class="cancelled"}'), undefined);
    if (failing) assert.equal(samples.get('falcone_flow_step_errors_total{step_kind="http.request",error_class="user"}'), 1);
    assert.equal(samples.get('falcone_flow_steps_running{step_kind="http.request"}'), 0);
  }
});

test('every code in the step error table records its declared class once', async () => {
  assert.equal(STEP_ERROR_CLASSES.MONGO_CONFLICT, 'user');
  assert.equal(STEP_ERROR_CLASSES.INSUFFICIENT_PRIVILEGE, 'platform');
  for (const [code, errorClass] of Object.entries(STEP_ERROR_CLASSES)) {
    const f = fixture('db.query', { run: async () => { throw new TaskError(code, 'private-step'); } });
    await executeNativeTask(f);
    const samples = sample(f.metrics);
    assert.equal(samples.get(`falcone_flow_step_errors_total{step_kind="db.query",error_class="${errorClass}"}`), 1, code);
    assert.equal(f.reports[0].body.error.code, code);
    assert.equal([...samples.keys()].filter(k => k.startsWith('falcone_flow_step_errors_total')).length, 1);
  }
});

test('step error producers cannot introduce an unlisted literal code', async () => {
  // Cover activities, their shared guards, native routes and executor mappings.
  // Storage/topic administration is excluded: these steps only read/write/publish.
  const sources = [
    ...['db-query', 'storage-get', 'storage-put', 'events-publish', 'email-send', 'smtp-client',
      'llm-complete', 'functions-invoke', 'http-request', 'ssrf', 'errors', 'limits', 'catalog',
      'execution-token', 'workspace-binding'].map(name => [`apps/workflow-worker/src/activities/${name}.mjs`]),
    ...['flow-resource-steps', 'flow-ai-completions', 'flow-function-invoke', 'flow-run-authority', 'dimension-quota']
      .map(name => [`apps/control-plane/${name}.mjs`]),
    ...['errors', 'postgres-data-executor', 'mongo-data-executor', 'events-executor', 'llm-executor',
      'llm-adapters/transport', 'llm-adapters/contract', 'byok-provider-guard', 'provider-auth', 'vector-capability'].map(name => [`apps/control-plane-executor/src/runtime/${name}.mjs`]),
    ['apps/workflow-worker/src/native-worker-runtime.mjs', 'export function createFunctionInvoker(', 'export async function executeNativeTask('],
    ['apps/control-plane/storage-handlers.mjs', 'function decodeObjectKey(', 'async function storageDeleteObject('],
    ['apps/control-plane/storage-handlers.mjs', 'export const STORAGE_INVALID_BODY', 'const sha256hex ='],
    ['apps/control-plane/kafka-handlers.mjs', 'export async function publishAuthorizedTopic(', 'async function consumeTopicMessages('],
  ];
  let checked = 0;
  const missing = new Set();
  for (const [path, start, end] of sources) {
    let source = await readFile(new URL(`../../${path}`, import.meta.url), 'utf8');
    if (start) {
      const from = source.indexOf(start);
      assert.ok(from >= 0, `Update code coverage boundary in ${path}: ${start}`);
      const to = source.indexOf(end, from);
      assert.ok(to > from, `Update code coverage boundary in ${path}: ${end}`);
      source = source.slice(from, to);
    }
    const patterns = [
      /\b(?:toNonRetryable|toRetryable|TaskError|adapterError|fail)\(\s*'([A-Z][A-Z0-9_]+)'/g,
      /\bclientError\([^;\n]*?,\s*'([A-Z][A-Z0-9_]+)'\)/g,
      /\b(?:refuse|refusal|err)\([^;\n]*?,\s*'([A-Z][A-Z0-9_]+)'/g,
      /\bSTORAGE_INVALID_BODY\s*=\s*'([A-Z][A-Z0-9_]+)'/g,
      /\b(?:code|reason):\s*'([A-Z][A-Z0-9_]+)'/g,
      /\bstorageFailure\([^;\n]*?,\s*'([A-Z][A-Z0-9_]+)'/g,
      /^\s*(LLM_PROVIDER_[A-Z_]+):\s*\d+/gm,
    ];
    for (const pattern of patterns) for (const [, code] of source.matchAll(pattern)) {
      checked++;
      if (!Object.hasOwn(STEP_ERROR_CLASSES, code)) missing.add(code);
    }
  }
  assert.deepEqual([...missing].sort(), [], 'Classify new error codes');
  assert.ok(checked > 150, 'Producer coverage must not silently disappear');
});


test('a rejected step without an error object is still a platform failure', async () => {
  const f = fixture('http.request', { run: async () => { throw undefined; } });
  await executeNativeTask(f);
  assert.equal(f.reports[0].operation, 'fail');
  assert.equal(f.reports[0].body.error.code, 'TASK_FAILED');
  assert.equal(sample(f.metrics).get('falcone_flow_step_errors_total{step_kind="http.request",error_class="platform"}'), 1);
  assert.equal(sample(f.metrics).get('falcone_flow_step_duration_seconds_count{step_kind="http.request",result="error"}'), 1);
});
